import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { validVerifiedBuild, type BuildDecision } from './build-needs'
import { checkGraph } from './graph-store'
import { checkpointInputs, interruptProgress, prepareRun, retainCheckpoints, runOrder } from './plan'
import { referenceKey, referencesMatch } from './run-references'
import {
  hasPending, validModelPreferences, type CanvasDoc, type Graph, type ModelPreferences, type ModelSettings,
  type Progress, type RunMode, type Timing, type UsageAttempt,
} from './shared'

// Prompt contents, answers and grants belong only to the live provider session.
export type PendingDecision = {
  id: number
  nodeId: string
  attemptId: string
  kind: 'approval' | 'input' | 'elicitation'
}

type RunNode = {
  nodeId: string
  parents: string[]
  status: Progress['status'] | 'ready' | 'waiting' | 'stale'
  attemptIds: string[]
  modelChanged?: true
  referenceKey?: string
  checkpointKey?: string
}

// The editable canvas can diverge from the approved inputs. Keep checkpoints
// and usage in their existing canvas collections, linked by node and attempt.
export type RunState = Timing & {
  id: string
  dispatchId: string
  canvasId: string
  projectId: string
  folder: string
  mode: RunMode
  graph: Graph
  // Null records dispatch without an agent default. Older runs have no snapshot.
  agentNodeSettings?: ModelSettings | null
  nodes: RunNode[]
  pendingDecisions: PendingDecision[]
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
      case 'declared': return d.need.kind !== 'source' && !d.build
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
    (run.agentNodeSettings !== null && !validModelPreferences({ agentNode: run.agentNodeSettings })) ||
    (run.mode !== 'run' && run.mode !== 'resume' && typeof run.mode?.retry !== 'string') ||
    !['running', 'interrupted', 'stopped', 'failed', 'completed'].includes(run.status) ||
    !Array.isArray(run.nodes) || !Array.isArray(run.pendingDecisions)) return false
  checkGraph(run.graph)
  const parents = dependencies(run.graph)
  const order = [...parents.keys()]
  const attempts = new Map(doc.usageAttempts?.map(a => [a.attemptId, a.nodeId]))
  return !hasPending(run.graph) && order.length === run.nodes.length && run.nodes.every((node, index) =>
    node?.nodeId === order[index] && isDeepStrictEqual(node.parents, parents.get(node.nodeId)) &&
    ['waiting', 'ready', 'running', 'failed', 'stopped', 'completed', 'stale'].includes(node.status) &&
    Array.isArray(node.attemptIds) && node.attemptIds.every(id => attempts.get(id) === node.nodeId) &&
    (node.modelChanged === undefined || (node.modelChanged === true && node.status === 'stale' && node.attemptIds.length > 0))) &&
    (run.buildDecisions === undefined || validBuildDecisions(run, run.buildDecisions)) &&
    run.pendingDecisions.every(d => validDecision(d) && Object.keys(d).length === 4 &&
      run.nodes.some(node => node.nodeId === d.nodeId && node.attemptIds.includes(d.attemptId)))
}

// Check the approved inputs and the actual chain of saved results. An older
// canvas without run metadata can still prove reachability and parent readiness.
export function recoverInputs(
  doc: CanvasDoc, graph: Graph, folder: string, docs: CanvasDoc[], verify = false, preferences?: ModelPreferences,
  unavailable?: ReadonlySet<string>, initial = docs,
): CanvasDoc {
  const { run } = doc
  if (!run && !doc.progress.length) return { ...doc, graph }
  if (run && (run.canvasId !== doc.id || run.projectId !== doc.projectId || relative(folder, run.folder))) {
    return { ...doc, graph, run: undefined, progress: [] }
  }
  const approved = run?.graph ?? doc.graph
  const parents = run ? new Map(run.nodes.map(n => [n.nodeId, n.parents])) : dependencies(approved)
  const tasks = new Map(graph.nodes.map(task => [task.id, task]))
  const events = new Map(doc.progress.map(event => [event.nodeId, event]))
  const checkpoints = checkpointInputs(doc, graph, preferences)
  const { valid, changedModels } = checkpoints
  const completed = new Set<string>()
  const canvas = { ...doc, graph }
  const states = new Map(run?.nodes.map(node => [node.nodeId, node]))
  for (const [id, inputs] of parents) {
    const event = events.get(id)
    const state = states.get(id)
    if ((!valid.has(id) && !changedModels.has(id)) ||
      inputs.some(parent => !valid.has(parent) || ((event || changedModels.has(id)) && !completed.has(parent))) ||
      !referencesMatch(tasks.get(id)!, canvas, docs, state?.referenceKey, unavailable, initial) ||
      (event?.status === 'completed' && !event.output?.trim()) ||
      (state && (state.status === 'completed') !== (event?.status === 'completed')) ||
      (verify && state && state.status !== 'stale' && state.checkpointKey !== checkpointKey(event))) {
      valid.delete(id)
      changedModels.delete(id)
    } else if (valid.has(id) && event?.status === 'completed') completed.add(id)
  }
  return retainCheckpoints(canvas, checkpoints)
}

export function beginRun(doc: CanvasDoc, mode: RunMode, folder: string, docs: CanvasDoc[], preferences?: ModelPreferences) {
  const prior = mode === 'run' ? undefined : doc.run
  const graph = structuredClone(doc.graph)
  const plan = prepareRun(graph, doc.progress, mode, prior)
  const { order, parents, retained } = plan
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
    } else if (typeof mode === 'object' && mode.retry !== nodeId && ready && old?.modelChanged) {
      // Retrying a sibling leaves this attempt eligible while its inputs still match.
      node.status = 'stale'
      node.modelChanged = true
      if (old.referenceKey) node.referenceKey = old.referenceKey
    }
    return node
  })
  const run: RunState = {
    id: prior?.id ?? randomUUID(), dispatchId: randomUUID(), status: 'running', startedAt: Date.now(),
    canvasId: doc.id, projectId: doc.projectId, folder, mode: structuredClone(mode), graph,
    nodes, pendingDecisions: [],
  }
  if (order.some(node => node.agentCreated && (!node.modelSettings || node.inheritedModelSettings !== undefined))) {
    run.agentNodeSettings = structuredClone(preferences?.agentNode ?? null)
  }
  return { canvas: { ...doc, run, progress: retained }, plan }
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
  return { ...run, nodes }
}

export function settleRun(run: RunState, stop: boolean, endedAt?: number): RunState {
  const retry = typeof run.mode === 'object' ? run.mode.retry : undefined
  const scheduled = run.nodes.filter(node => retry === undefined || node.nodeId === retry)
  const complete = !run.pendingDecisions.length && scheduled.every(node => node.status === 'completed')
  const failed = scheduled.some(node => node.status === 'failed')
  const waiting = new Set(run.buildDecisions?.filter(d =>
    d.need.kind === 'runtime' && d.state !== 'satisfied' && d.state !== 'declared').map(d => d.childId))
  const buildDecisions = stop ? [] : run.buildDecisions?.flatMap<BuildDecision>(decision => {
    const { childId, need, state } = decision
    // A launch in flight at shutdown is neither a live runtime nor permission
    // to start another. An explicit resume will verify current inputs afresh.
    if (state === 'restarting') return [{
      childId, need, state: 'failed', reason: 'The runtime restart was interrupted. Resume to check again.',
    }]
    return state === 'declared' || state === 'confirmed' || state === 'satisfied' || state === 'failed' ? [decision] : []
  })
  return {
    ...run,
    ...(run.startedAt !== undefined && endedAt !== undefined && { endedAt }),
    status: stop ? 'stopped' : complete ? 'completed' : failed ? 'failed' : 'interrupted',
    pendingDecisions: stop ? [] : run.pendingDecisions,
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
