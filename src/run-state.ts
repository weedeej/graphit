import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { validVerifiedBuild, type BuildDecision } from './build-needs'
import { checkGraph } from './graph-store'
import { validTaskPreference, type TaskPreference } from './model-preferences'
import { interruptProgress, prepareRun, progressAfterEdit, runOrder, taskGraph } from './plan'
import { referenceKey } from './run-references'
import { hasPending, type CanvasDoc, type Graph, type Progress, type RunMode, type UsageAttempt } from './shared'
import { appRestartIntent, hasFailedRestart } from './app-restart'

// Prompt contents, answers and grants belong only to the live provider session.
export type PendingDecision = {
  id: number
  nodeId: string
  attemptId: string
  kind: 'approval' | 'input' | 'elicitation'
}

// A restart is attached to a checked task's successful result, never a worker message.
export type AppRestartRequest = {
  canvasId: string
  runId: string
  dispatchId: string
  nodeId: string
  attemptId: string
}

type AppRestart = AppRestartRequest & {
  state: 'pending' | 'consumed' | 'failed'
  source: 'manual'
}

type RunNode = {
  nodeId: string
  parents: string[]
  status: Progress['status'] | 'ready' | 'waiting' | 'stale'
  attemptIds: string[]
  referenceKey?: string
  checkpointKey?: string
}

// The editable canvas can diverge from the approved inputs. Keep checkpoints
// and usage in their existing canvas collections, linked by node and attempt.
export type RunState = {
  id: string
  dispatchId: string
  canvasId: string
  projectId: string
  folder: string
  mode: RunMode
  graph: Graph
  preferences: TaskPreference[]
  nodes: RunNode[]
  pendingDecisions: PendingDecision[]
  appRestarts?: AppRestart[]
  // Evidence for this dispatch only. A fresh dispatch always checks live inputs.
  buildDecisions?: BuildDecision[]
  status: 'running' | 'interrupted' | 'stopped' | 'failed' | 'completed'
}

function checkpointKey(event?: Progress) {
  if (!event || (event.status !== 'completed' && !event.handoff)) return
  // Interrupting a running step changes its status without changing its result.
  const { output, handoff } = interruptProgress(event)
  return createHash('sha256').update(JSON.stringify([output, handoff])).digest('hex')
}

function dependencies(graph: Graph) {
  const parents = new Map(runOrder(graph).map(node => [node.id, [] as string[]]))
  for (const { source, target } of graph.edges) if (parents.has(source)) parents.get(target)?.push(source)
  return parents
}

export function validDecision(decision: PendingDecision) {
  return Number.isSafeInteger(decision?.id) && typeof decision.nodeId === 'string' &&
    typeof decision.attemptId === 'string' && ['approval', 'input', 'elicitation'].includes(decision.kind)
}

function checked(run: RunState, nodeId: string) {
  const step = run.graph.nodes.find(node => node.id === nodeId)
  return !!step && appRestartIntent(step).state === 'requested'
}

export function appRestartAvailable(run: RunState, nodeId: string) {
  const node = run.nodes.find(node => node.nodeId === nodeId)
  return run.status === 'running' && (typeof run.mode !== 'object' || run.mode.retry === nodeId) &&
    (node?.status === 'ready' || node?.status === 'running') &&
    !run.appRestarts?.some(record => record.nodeId === nodeId) && checked(run, nodeId)
}

export function pendingAppRestarts(run: RunState): AppRestartRequest[] {
  return (run.appRestarts ?? []).filter(record => record.state === 'pending')
    .map(({ canvasId, runId, dispatchId, nodeId, attemptId }) => ({ canvasId, runId, dispatchId, nodeId, attemptId }))
}

function validAppRestarts(run: RunState) {
  const { appRestarts } = run
  if (appRestarts === undefined) return true
  if (!Array.isArray(appRestarts) || new Set(appRestarts.map(r => r?.nodeId)).size !== appRestarts.length) return false
  return appRestarts.every(record => {
    if (!record || Object.keys(record).length !== 7 || record.source !== 'manual' ||
      record.canvasId !== run.canvasId || record.runId !== run.id ||
      typeof record.dispatchId !== 'string' || !record.dispatchId || !checked(run, record.nodeId)) return false
    const node = run.nodes.find(node => node.nodeId === record.nodeId)
    if (!node?.attemptIds.includes(record.attemptId)) return false
    if (record.state === 'consumed') return run.mode !== 'run' || record.dispatchId === run.dispatchId
    return (record.state === 'pending' || record.state === 'failed') && record.dispatchId === run.dispatchId &&
      node.status === 'completed' && node.attemptIds.at(-1) === record.attemptId
  })
}

export function validBuildDecisions(run: RunState, decisions: BuildDecision[]) {
  if (!Array.isArray(decisions)) return false
  const tasks = new Map(run.nodes.filter(node => node.status !== 'stale').map(node => [node.nodeId, node.status]))
  const needs = new Map(run.graph.nodes.filter(node => tasks.has(node.id)).map(node => [node.id, node.needs]))
  return decisions.every(d => {
    if (!d || !needs.get(d.childId)?.some(need => isDeepStrictEqual(need, d.need)) ||
      Object.keys(d).some(key => !['childId', 'need', 'state', 'reason', 'build'].includes(key)) ||
      typeof d.reason !== 'string' || !d.reason.trim() ||
      (d.build !== undefined && !validVerifiedBuild(d.build))) return false
    const ready = d.need.producerIds.every(id => tasks.get(id) === 'completed')
    switch (d.state) {
      case 'restarting':
      case 'confirmed': return ready && d.need.kind === 'runtime' && !!d.build?.capabilities.includes(d.need.target)
      case 'satisfied': return d.need.kind === 'artifact' ? ready && !!d.build : !d.build
      case 'anticipated': return d.need.kind === 'runtime' && !d.build
      case 'waiting': return d.need.kind === 'artifact'
      case 'building': return ready && d.need.kind !== 'source' && !d.build
      case 'build':
      case 'failed': return d.need.kind !== 'source' && !d.build
      default: return false
    }
  })
}

export function validRun(doc: CanvasDoc) {
  const { run } = doc
  if (run === undefined) return true
  if (!run || typeof run.id !== 'string' || !run.id || typeof run.dispatchId !== 'string' || !run.dispatchId ||
    typeof run.projectId !== 'string' || typeof run.folder !== 'string' || !isAbsolute(run.folder) ||
    typeof run.canvasId !== 'string' ||
    (run.mode !== 'run' && run.mode !== 'resume' && typeof run.mode?.retry !== 'string') ||
    !['running', 'interrupted', 'stopped', 'failed', 'completed'].includes(run.status) ||
    !Array.isArray(run.preferences) || !run.preferences.every(validTaskPreference) ||
    !Array.isArray(run.nodes) || !Array.isArray(run.pendingDecisions)) return false
  checkGraph(run.graph)
  const parents = dependencies(run.graph)
  const order = [...parents.keys()]
  const attempts = new Map(doc.usageAttempts?.map(a => [a.attemptId, a.nodeId]))
  return !hasPending(run.graph) && order.length === run.nodes.length && run.nodes.every((node, index) =>
    node?.nodeId === order[index] && isDeepStrictEqual(node.parents, parents.get(node.nodeId)) &&
    ['waiting', 'ready', 'running', 'failed', 'stopped', 'completed', 'stale'].includes(node.status) &&
    Array.isArray(node.attemptIds) && node.attemptIds.every(id => attempts.get(id) === node.nodeId)) &&
    validAppRestarts(run) &&
    (run.buildDecisions === undefined || validBuildDecisions(run, run.buildDecisions)) &&
    run.pendingDecisions.every(d => validDecision(d) && Object.keys(d).length === 4 &&
      run.nodes.some(node => node.nodeId === d.nodeId && node.attemptIds.includes(d.attemptId)))
}

// Check the approved inputs and the actual chain of saved results. An older
// canvas without run metadata can still prove reachability and parent readiness.
export function recoverInputs(doc: CanvasDoc, graph: Graph, folder: string, docs: CanvasDoc[], verify = false): CanvasDoc {
  const { run } = doc
  if (!run && !doc.progress.length) return { ...doc, graph }
  if (run && (run.canvasId !== doc.id || run.projectId !== doc.projectId || relative(folder, run.folder))) {
    return { ...doc, graph, run: undefined, progress: [] }
  }
  const approved = run?.graph ?? doc.graph
  const parents = run ? new Map(run.nodes.map(n => [n.nodeId, n.parents])) : dependencies(approved)
  const tasks = new Map(graph.nodes.map(task => [task.id, task]))
  const events = new Map(doc.progress.map(event => [event.nodeId, event]))
  const candidates = [...parents.keys()].map(nodeId => ({ nodeId, status: 'running' as const }))
  const valid = new Set(progressAfterEdit(approved, graph, candidates).map(p => p.nodeId))
  const completed = new Set<string>()
  const canvas = { ...doc, graph }
  const states = new Map(run?.nodes.map(node => [node.nodeId, node]))
  for (const [id, inputs] of parents) {
    const event = events.get(id)
    const state = states.get(id)
    if (!valid.has(id) || inputs.some(parent => !valid.has(parent) || (event && !completed.has(parent))) ||
      state?.status === 'stale' || (state?.referenceKey !== undefined &&
        state.referenceKey !== referenceKey(tasks.get(id)!, canvas, docs)) ||
      (event?.status === 'completed' && !event.output?.trim()) ||
      (state && (state.status === 'completed') !== (event?.status === 'completed')) ||
      (verify && state && state.checkpointKey !== checkpointKey(event))) {
      valid.delete(id)
    } else if (event?.status === 'completed') completed.add(id)
  }
  canvas.progress = doc.progress.filter(event => valid.has(event.nodeId))
  if (run && valid.size !== parents.size) {
    const nodes = run.nodes.map<RunNode>(node => {
      if (valid.has(node.nodeId)) return node
      return { ...node, status: 'stale' }
    })
    // Edits invalidate unfinished requests. An upstream change cannot repeat
    // a verified restart unless the checked task itself also changes.
    const appRestarts = run.appRestarts?.filter(({ nodeId, state }) => {
      if (valid.has(nodeId)) return true
      const next = tasks.get(nodeId)
      return state === 'consumed' && next && appRestartIntent(next).state === 'requested' &&
        approved.nodes.find(node => node.id === nodeId)?.instruction === next.instruction
    })
    canvas.run = {
      ...run, nodes,
      pendingDecisions: run.pendingDecisions.filter(d => valid.has(d.nodeId)),
      ...(appRestarts && { appRestarts }),
      ...(run.buildDecisions && { buildDecisions: run.buildDecisions.filter(d => valid.has(d.childId)) }),
    }
  }
  return canvas
}

// Check the settled checkpoint after recoverInputs has verified the project,
// references and result chain. Only completed turns can safely cross a relaunch.
export function canRelaunchApp(doc: CanvasDoc, state: 'pending' | 'consumed' = 'pending') {
  const { run } = doc
  if (!run || doc.completed || (run.status !== 'interrupted' && run.status !== 'completed') ||
    run.canvasId !== doc.id || run.projectId !== doc.projectId || run.pendingDecisions.length ||
    hasPending(doc.graph) || !isDeepStrictEqual(taskGraph(run.graph), taskGraph(doc.graph)) ||
    !validAppRestarts(run)) return false
  const retry = typeof run.mode === 'object' ? run.mode.retry : undefined
  const scheduled = run.nodes.filter(node => retry === undefined || node.nodeId === retry)
  if (!scheduled.length || scheduled.every(node => node.status === 'completed') !== (run.status === 'completed') ||
    run.buildDecisions?.some(d => d.state === 'failed' && (retry === undefined || d.childId === retry))) return false

  const requests = run.appRestarts?.filter(record => record.dispatchId === run.dispatchId)
  const attempts = new Map(doc.usageAttempts?.map(a => [a.attemptId, a]))
  if (!requests?.length || !requests.every(record => {
    const node = scheduled.find(node => node.nodeId === record.nodeId)
    const attempt = attempts.get(record.attemptId)
    return record.state === state && node?.status === 'completed' && node.attemptIds.at(-1) === record.attemptId &&
      attempt?.nodeId === record.nodeId && attempt.status === 'completed'
  })) return false

  const events = new Map(doc.progress.map(event => [event.nodeId, event]))
  return scheduled.every(node => {
    const event = events.get(node.nodeId)
    if (node.checkpointKey !== checkpointKey(event)) return false
    if (node.status === 'completed') return event?.status === 'completed' && !!event.output?.trim()
    if (!event) return node.status === 'ready' || node.status === 'waiting'
    // A failed sibling handoff is recoverable only after an explicit Resume
    // selected it for retry. Keep completed steps in the replacement process.
    if (run.mode === 'resume' && node.status === 'ready' && event.handoff &&
      (event.status === 'failed' || event.status === 'stopped') &&
      event.handoff.steps.every(step => step.status !== 'running')) return true
    // A worker in the middle of an operation might already have performed
    // its side effects. Leave that recovery to the user.
    const last = node.attemptIds.at(-1)
    return (node.status === 'stopped' || node.status === 'ready' || node.status === 'waiting') &&
      !!last && attempts.get(last)?.status === 'completed' && event.status === 'stopped' &&
      !!event.handoff?.steps.some(step => step.status === 'pending') &&
      event.handoff.steps.every(step => step.status === 'completed' || step.status === 'pending')
  })
}

export function canContinueAppRestart(doc: CanvasDoc) {
  return doc.run?.status === 'interrupted' && canRelaunchApp(doc, 'consumed')
}

export function beginRun(doc: CanvasDoc, mode: RunMode, preferences: TaskPreference[], folder: string, docs: CanvasDoc[],
  continuingRetry = false) {
  const prior = mode === 'run' ? undefined : doc.run
  const restarting = hasFailedRestart(prior) || prior?.appRestarts?.some(r => r.state === 'pending')
  if (typeof mode === 'object' && restarting) {
    throw new Error('Resume the Graphit restart before retrying a task.')
  }
  // A failed launch after a successful single-node Retry must neither rerun
  // the task nor change the user's selection to the entire graph.
  const retryRestart = restarting && typeof prior?.mode === 'object'
  if (retryRestart) mode = prior.mode
  const plan = prepareRun(doc.graph, doc.progress, mode, continuingRetry)
  const { order, parents } = plan
  const retained = retryRestart ? doc.progress : plan.retained
  const previous = new Map(prior?.nodes.map(node => [node.nodeId, node]))
  const events = new Map(retained.map(event => [event.nodeId, event]))
  const nodes = order.map<RunNode>(task => {
    const nodeId = task.id
    const inputs = [...parents.get(nodeId)!]
    const event = events.get(nodeId)
    const old = previous.get(nodeId)
    const ready = inputs.every(input => events.get(input)?.status === 'completed')
    const node: RunNode = {
      nodeId, parents: inputs, status: ready ? 'ready' : 'waiting',
      attemptIds: old?.attemptIds ?? [],
    }
    if (event) {
      if (event.status === 'completed' || (typeof mode === 'object' && mode.retry !== nodeId)) node.status = event.status
      const saved = old?.checkpointKey ?? checkpointKey(event)
      if (saved) node.checkpointKey = saved
      const key = old?.referenceKey ?? referenceKey(task, doc, docs)
      if (key) node.referenceKey = key
      if (!old) node.attemptIds = doc.usageAttempts?.filter(a => a.nodeId === nodeId).map(a => a.attemptId) ?? []
    }
    return node
  })
  const dispatchId = randomUUID()
  const run: RunState = {
    id: prior?.id ?? randomUUID(), dispatchId, status: 'running',
    canvasId: doc.id, projectId: doc.projectId, folder, mode: structuredClone(mode), graph: structuredClone(doc.graph),
    preferences: preferences.map(({ text, settings }) => ({ text, settings: { ...settings } })), nodes, pendingDecisions: [],
    // Resume and Retry share a run. Never re-arm a restart already used by that node.
    ...(prior?.appRestarts && {
      appRestarts: prior.appRestarts.filter(record => nodes.some(n => n.nodeId === record.nodeId))
        .map(record => record.state === 'consumed' ? record : { ...record, dispatchId, state: 'pending' }),
    }),
  }
  return { ...doc, run, progress: retained }
}

export function advanceRun(doc: CanvasDoc, docs: CanvasDoc[], nodeId: string, event?: Progress, attempt?: UsageAttempt) {
  const { run } = doc
  if (!run) return
  const index = run.nodes.findIndex(node => node.nodeId === nodeId)
  const current = run.nodes[index]
  const newAttempt = attempt && !current.attemptIds.includes(attempt.attemptId)
  if (!event && attempt && !newAttempt) return run
  const updated = { ...current }
  if (current.status === 'ready') {
    const task = run.graph.nodes.find(node => node.id === nodeId)!
    const key = referenceKey(task, doc, docs)
    // A reference may have changed while waiting for parents or a build.
    if (current.referenceKey && key !== current.referenceKey) {
      throw new Error('A referenced input changed before this task could resume.')
    }
    if (key) updated.referenceKey = key
  }
  if (newAttempt) {
    updated.attemptIds = [...updated.attemptIds, attempt.attemptId]
  }
  updated.status = event?.status ?? 'running'
  if (event) {
    const saved = checkpointKey(event)
    if (saved) updated.checkpointKey = saved
    else delete updated.checkpointKey
  }
  if (event?.status !== 'completed') return { ...run, nodes: run.nodes.with(index, updated) }
  const completed = new Set(run.nodes.filter(n => n.status === 'completed').map(n => n.nodeId))
  completed.add(nodeId)
  const nodes = run.nodes.map<RunNode>(node => {
    if (node.nodeId === nodeId) return updated
    if (node.status === 'waiting' && node.parents.every(id => completed.has(id))) return { ...node, status: 'ready' }
    return node
  })
  if (!appRestartAvailable(run, nodeId)) return { ...run, nodes }
  const last = updated.attemptIds.at(-1)
  const success = attempt ?? doc.usageAttempts?.find(a => a.attemptId === last)
  if (!success || success.status !== 'completed' || success.attemptId !== last || success.nodeId !== nodeId) {
    throw new Error('Graphit could not verify the completed task for restart.')
  }
  const record: AppRestart = {
    canvasId: run.canvasId, runId: run.id, dispatchId: run.dispatchId, nodeId, attemptId: success.attemptId,
    source: 'manual', state: 'pending',
  }
  return { ...run, nodes, appRestarts: [...(run.appRestarts ?? []), record] }
}

export function settleRun(run: RunState, stop: boolean): RunState {
  const retry = typeof run.mode === 'object' ? run.mode.retry : undefined
  const scheduled = run.nodes.filter(node => retry === undefined || node.nodeId === retry)
  const complete = !run.pendingDecisions.length && scheduled.every(node => node.status === 'completed')
  const failed = scheduled.some(node => node.status === 'failed')
  const waiting = new Set(run.buildDecisions?.filter(d =>
    d.need.kind === 'runtime' && d.state !== 'satisfied').map(d => d.childId))
  const buildDecisions = stop ? [] : run.buildDecisions?.flatMap<BuildDecision>(decision => {
    const { childId, need, state } = decision
    // A launch in flight at shutdown is neither a live runtime nor permission
    // to start another. An explicit resume will verify current inputs afresh.
    if (state === 'restarting') return [{
      childId, need, state: 'failed', reason: 'The runtime restart was interrupted. Resume to check again.',
    }]
    return state === 'confirmed' || state === 'satisfied' || state === 'failed' ? [decision] : []
  })
  return {
    ...run,
    status: stop ? 'stopped' : complete ? 'completed' : failed ? 'failed' : 'interrupted',
    pendingDecisions: stop ? [] : run.pendingDecisions,
    ...(stop && run.appRestarts && { appRestarts: run.appRestarts.filter(r => r.state === 'consumed') }),
    ...(run.buildDecisions && { buildDecisions }),
    nodes: run.nodes.map(node => {
      if (!stop && waiting.has(node.nodeId) &&
        (node.status === 'ready' || node.status === 'running' || node.status === 'stopped')) {
        return { ...node, status: 'waiting' }
      }
      if (node.status === 'running' || (stop && (node.status === 'ready' || node.status === 'waiting'))) {
        return { ...node, status: 'stopped' }
      }
      return node
    }),
  }
}
