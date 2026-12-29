import { agentBuildDecisions } from './agent-build-decisions'
import { completedEdits } from './experiment'
import { ExternalTargetError, targetUnavailable } from './external-targets'
import { checkResume, prepareRun, runPath, RunReadinessError, startNodeId } from './plan'
import type { PendingDecision, RunState } from './run-state'
import type { Activity, CanvasDoc, RunMode, Step, Subagent, Timing, UsageAttempt, WorkHandoff } from './shared'
import { chatUsage, nodeUsage, summarizeUsage, uniqueAttempts } from './usage'

// Keep a revision stable while clocks advance on each client.
export function timingView({ startedAt, endedAt }: Timing = {}) {
  return { ...(startedAt !== undefined && { startedAt }), ...(endedAt !== undefined && { endedAt }) }
}

function subagentView({ id, name, state, streaming, lifecycle }: Subagent) {
  return { id, name, state, streaming, lifecycle }
}

export function activityMetadata(item: Omit<Activity, 'nodeId'>) {
  const { attemptId, subagent } = item
  return { attemptId, ...timingView(item), ...(subagent && { subagent: subagentView(subagent) }) }
}

function logView(entries: Activity[]) {
  const paths = new Set<string>()
  const activity = entries.map(item => {
    const { nodeId, id, kind, text, sender, connectionId, status } = item
    const editedPaths = completedEdits(item)
    for (const path of editedPaths) paths.add(path)
    return { nodeId, id, kind, text, sender, status, ...(connectionId && { connectionId }),
      ...activityMetadata(item), ...(editedPaths.length && { editedPaths }) }
  })
  return { activity, editedPaths: [...paths] }
}

function attemptView(attempt: UsageAttempt) {
  const { nodeId, attemptId, status, stepIndex, provider, model, modelUsage } = attempt
  return {
    nodeId, attemptId, status, stepIndex, provider, model, ...timingView(attempt),
    ...(Array.isArray(modelUsage) && { models: modelUsage.map(part => part?.model) }),
    ...summarizeUsage([attempt]),
  }
}

export function chatUsageView(turns: Parameters<typeof chatUsage>[0]) {
  const { groups, total } = chatUsage(turns)
  return {
    attempts: groups.flatMap((attempts, index) => attempts.map(item => ({ ...attemptView(item), turn: index + 1 }))),
    usage: summarizeUsage(total),
  }
}

// Older checkpoints may predate usage recording. Keep individual measurements
// available without claiming the known subtotal covers the whole execution.
function totalUsage(attempts: UsageAttempt[], canvas: CanvasDoc) {
  const recorded = new Set(attempts.map(attempt => attempt.nodeId))
  return summarizeUsage(canvas.progress.some(event => !recorded.has(event.nodeId)) ? [] : attempts)
}

export function activityView(canvas: CanvasDoc, nodeId?: string) {
  const { projectId, id: canvasId } = canvas
  if (nodeId !== undefined && !canvas.graph.nodes.some(node => node.id === nodeId)) {
    throw new ExternalTargetError(targetUnavailable)
  }
  const node = nodeId === undefined ? undefined : nodeUsage(canvas, nodeId)
  const attempts = node?.attempts ?? uniqueAttempts(canvas.usageAttempts ?? [])
  const entries = node ? canvas.activity.filter(item => item.nodeId === nodeId) : canvas.activity
  return {
    projectId, canvasId, ...(node && { nodeId }), ...logView(entries),
    attempts: attempts.map(attemptView), usage: node ? summarizeUsage(attempts) : totalUsage(attempts, canvas),
    ...(node?.upstream && { upstream: summarizeUsage(node.upstream) }),
    ...(node?.downstream && { downstream: summarizeUsage(node.downstream) }),
  }
}

type Blockage = {
  nodeId: string
  reason: 'rejected' | 'missing-producer' | 'dependency' | 'build'
  blockedBy: string[]
}

function blockedWork(path: ReturnType<typeof runPath>, tasks: Map<string, Step>, run?: RunState) {
  // The scheduler omits rejected paths and missing producers from run.nodes,
  // but retains their edges in topological order, including blocked joins.
  const { parents, blocked, unavailableProducer } = path
  const blockedBuilds = new Set(run?.buildDecisions?.filter(decision => decision.state === 'failed' ||
    (decision.state === 'confirmed' && run.status !== 'running')).map(decision => decision.childId))
  const unavailable = new Set(run?.nodes.filter(node => node.status === 'failed').map(node => node.nodeId))
  const result: Blockage[] = []
  for (const [nodeId, inputs] of parents) {
    const task = tasks.get(nodeId)!
    const blockedBy = [...inputs].filter(id => unavailable.has(id))
    if (blocked.has(nodeId) && task.rejected) {
      result.push({ nodeId, reason: 'rejected', blockedBy: [] })
    } else if (unavailableProducer.has(nodeId)) {
      const missing = task.needs?.flatMap(need => need.producerIds.filter(id => !inputs.has(id))) ?? []
      result.push({ nodeId, reason: missing.length ? 'missing-producer' : 'dependency',
        blockedBy: [...new Set([...missing, ...blockedBy])] })
    } else if (blockedBy.length) {
      result.push({ nodeId, reason: 'dependency', blockedBy })
    } else if (blockedBuilds.has(nodeId)) {
      result.push({ nodeId, reason: 'build', blockedBy: [] })
    } else continue
    unavailable.add(nodeId)
  }
  return result
}

export function runPlanView(canvas: CanvasDoc, inputs: CanvasDoc | string, nodeId?: string) {
  const { projectId, id: canvasId, graph, progress } = canvas
  const tasks = new Map(graph.nodes.map(node => [node.id, node]))
  if (nodeId !== undefined && !tasks.has(nodeId)) throw new ExternalTargetError(targetUnavailable)
  const path = runPath(graph)
  function preview(mode: RunMode) {
    if (typeof inputs === 'string') return { available: false, reason: inputs }
    try {
      if (mode === 'resume') checkResume(graph, progress)
      const plan = prepareRun(graph, inputs.progress, mode, inputs.run)
      const retained = new Set(plan.retained.map(event => event.nodeId))
      return {
        available: true, scheduled: plan.pending.map(task => task.id), retained: [...retained],
        cleared: progress.filter(event => !retained.has(event.nodeId)).map(event => event.nodeId),
      }
    } catch (error) {
      if (error instanceof RunReadinessError) return { available: false, reason: error.publicMessage }
      throw error
    }
  }
  return {
    projectId, canvasId, startId: startNodeId(graph) ?? null, order: path.order.map(task => task.id),
    blocked: blockedWork(path, tasks),
    missingInstructions: path.order.filter(task => !task.instruction.trim()).map(task => task.id),
    run: preview('run'), resume: preview('resume'),
    ...(nodeId !== undefined && { retry: { nodeId, ...preview({ retry: nodeId }) } }),
  }
}

function handoffView(handoff: WorkHandoff) {
  const { summary, output, steps } = handoff
  return {
    summary, output,
    steps: steps.map(({ focus, status, attemptId, output }) => ({ focus, status, attemptId, output })),
  }
}

export function runView(canvas: CanvasDoc, live: { stopping: boolean; prompts: PendingDecision[] }) {
  const { projectId, id: canvasId, run } = canvas
  if (!run) throw new ExternalTargetError(targetUnavailable)
  const { id: runId, dispatchId, status, mode } = run
  const terminal = status !== 'running'
  const tasks = new Map(run.graph.nodes.map(task => [task.id, task]))
  const checkpoints = new Map(canvas.progress.map(event => [event.nodeId, event]))
  // A retry replaces the dispatch log while keeping earlier attempts in the
  // run's accounting. A new Run starts its own lineage on the same canvas.
  const ids = new Set(run.nodes.flatMap(node => node.attemptIds))
  const attempts = uniqueAttempts(canvas.usageAttempts?.filter(item => ids.has(item.attemptId)) ?? [])
  const byAttempt = new Map(attempts.map(item => [item.attemptId, item]))
  const nodes = run.nodes.map(({ nodeId, parents, status, attemptIds }) => {
    const event = checkpoints.get(nodeId)
    const records = attemptIds.map(id => byAttempt.get(id)!)
    return {
      nodeId, title: tasks.get(nodeId)!.title, parents: [...parents], status, ...timingView(event),
      output: event?.output, handoff: event?.handoff && handoffView(event.handoff),
      attemptIds: [...attemptIds], attempts: records.map(attemptView), usage: summarizeUsage(records),
    }
  })
  const activeSteps = terminal ? [] : nodes.filter(node => node.status === 'running').map(node => {
    const attempt = node.attempts.findLast(item => item.status === 'running')
    const steps = node.handoff?.steps
    const index = steps?.findIndex(step => step.status === 'running')
    const stepIndex = index !== undefined && index >= 0 ? index : attempt?.stepIndex
    const step = stepIndex === undefined ? undefined : steps?.[stepIndex]
    return { nodeId: node.nodeId, attemptId: step?.attemptId ?? attempt?.attemptId, stepIndex, focus: step?.focus }
  })
  // Prompt registry IDs are live identities. Persisted decisions can survive
  // an interruption and their dispatch-local IDs cannot address live prompts.
  const requests = live.prompts.filter(request => activeSteps.some(step =>
    step.nodeId === request.nodeId && step.attemptId === request.attemptId))
    .map(({ id, nodeId, attemptId, kind }) => ({ id, nodeId, attemptId, kind }))
  const failed = nodes.filter(node => node.status === 'failed').map(({ nodeId, output }) => ({ nodeId, output }))
  return {
    projectId, canvasId, runId, dispatchId, mode: typeof mode === 'object' ? { retry: mode.retry } : mode,
    status, stopping: !terminal && live.stopping, terminal, ...timingView(run),
    progress: { completed: nodes.filter(node => node.status === 'completed').length, total: nodes.length },
    nodes, activeSteps, blocked: blockedWork(runPath(run.graph), tasks, run), failed, requests,
    buildDecisions: agentBuildDecisions(run.buildDecisions ?? []),
    ...logView(canvas.activity.filter(item => item.id.startsWith(dispatchId + ':'))),
    attempts: attempts.map(attemptView), usage: totalUsage(attempts, canvas),
  }
}
