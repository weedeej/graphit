import type { ChildNeed } from './child-needs'
import { resolveModelSettings } from './model-preferences'
import { isDetached, sameRef } from './node-context'
import {
  hasPending, type Activity, type CanvasDoc, type Graph, type ModelPreferences, type ModelSettings, type Progress,
  type RunMode, type Step,
} from './shared'
import { subagentActive } from './subagent-activity'

export function taskGraph(graph: Graph): Graph {
  const nodes = graph.nodes.filter(node => node.additionOf === undefined)
  if (nodes.length === graph.nodes.length) return graph
  const ids = new Set(nodes.map(node => node.id))
  const edges = graph.edges.filter(edge => ids.has(edge.source) && ids.has(edge.target))
  return { ...graph, nodes, edges }
}

export function executionOrder(graph: Graph): Step[] {
  return graphOrder(graph).filter(node => node.additionOf === undefined)
}

export function startNodeId(graph: Graph): string | undefined {
  return graph.startId ?? executionOrder(graph)[0]?.id
}

// A task is reachable when it is Start or has an already-reachable parent.
// A parent outside this run is only required when explicitly named as a producer.
function reachable(graph: Graph) {
  const tasks = executionOrder(graph)
  const start = graph.startId ?? tasks[0]?.id
  const incoming = new Map(tasks.map(task => [task.id, new Set<string>()]))
  for (const edge of graph.edges) incoming.get(edge.target)?.add(edge.source)
  const parents = new Map<string, Set<string>>()
  const blocked = new Set<string>()
  const unavailableProducer = new Set<string>()
  const order = tasks.filter(({ id, rejected, needs }) => {
    const inputs = incoming.get(id)!
    for (const parent of inputs) if (!parents.has(parent)) inputs.delete(parent)
    if (id !== start && !inputs.size) return false
    // Keep the path through a blocked step visible to joins so they cannot
    // run with a missing prerequisite just because another branch is ready.
    parents.set(id, inputs)
    const rejectedInput = [...inputs].some(parent => blocked.has(parent) && !unavailableProducer.has(parent))
    if (!rejected && !rejectedInput) {
      const missing = needs?.some(need => need.producerIds.some(producer => !inputs.has(producer)))
      if (!missing && ![...inputs].some(parent => unavailableProducer.has(parent))) return true
      unavailableProducer.add(id)
    }
    blocked.add(id)
    return false
  })
  return { tasks: tasks.filter(node => !node.rejected && !blocked.has(node.id)), order, parents, blocked, unavailableProducer }
}

export function runPath(graph: Graph) {
  const { order, parents, blocked, unavailableProducer } = reachable(graph)
  return { order, parents, blocked, unavailableProducer }
}

export function upstreamOf(order: Step[], parents: Map<string, Set<string>>) {
  const ancestors = new Map<string, Set<string>>()
  for (const { id } of order) {
    const inputs = parents.get(id)!
    const upstream = new Set(inputs)
    for (const parent of inputs) {
      for (const ancestor of ancestors.get(parent)!) upstream.add(ancestor)
    }
    ancestors.set(id, upstream)
  }
  return ancestors
}

export function runOrder(graph: Graph): Step[] {
  return reachable(graph).order
}

export function canResume(order: Step[], results: ReadonlyMap<string, Progress>) {
  return results.size > 0 && order.some(node => results.get(node.id)?.status !== 'completed')
}

// History belongs to the task, even if its result is stale or it's no longer reachable.
export function activityAfterEdit(graph: Graph, activity: Activity[]): Activity[] {
  if (!activity.length) return activity
  const tasks = new Set(graph.nodes.filter(node => node.additionOf === undefined).map(node => node.id))
  return activity.filter(item => tasks.has(item.nodeId))
}

// A worker may disappear before its last update. Close only the affected
// attempt, preserving finished rows and the event-time state on its messages.
export function settledActivity<T extends Omit<Activity, 'nodeId'>>(
  activity: T[], endedAt?: number, include?: (item: T) => boolean,
): T[] {
  let result = activity
  for (const [index, item] of activity.entries()) {
    const agent = item.subagent
    const active = agent?.lifecycle && subagentActive(agent.state)
    if ((!active && item.status !== 'running') || (include && !include(item))) continue
    const next = { ...item }
    if (active) {
      next.subagent = { id: agent.id, name: agent.name, state: 'stopped', lifecycle: true }
      next.text = 'Subagent ' + agent.name + ' · Stopped'
      next.status = 'completed'
    } else {
      delete next.status
    }
    // A provider's clock can be ahead of the desktop that stopped it.
    if (item.startedAt !== undefined && item.endedAt === undefined && endedAt !== undefined && endedAt >= item.startedAt) {
      next.endedAt = endedAt
    }
    if (result === activity) result = activity.slice()
    result[index] = next
  }
  return result
}

export function interruptProgress(event: Progress, endedAt?: number): Progress {
  if (event.status !== 'running') return event
  const stopped: Progress = { ...event, status: 'stopped' }
  if (event.startedAt !== undefined && endedAt !== undefined && endedAt >= event.startedAt) stopped.endedAt = endedAt
  if (event.handoff) {
    const { handoff } = event
    const finished = [handoff, ...handoff.steps.filter(step => step.status === 'completed')]
    stopped.output = finished.map(turn => turn.output).filter(Boolean).join('\n\n')
    stopped.additions = finished.flatMap(turn => turn.additions ?? [])
    stopped.handoff = {
      ...handoff,
      steps: handoff.steps.map(step => step.status === 'running' ? { ...step, status: 'stopped' } : step),
    }
  }
  return stopped
}

function sameMentions(before: Step, after: Step, field: 'title' | 'instruction') {
  const prior = before.mentions?.[field] ?? [], next = after.mentions?.[field] ?? []
  // Renaming a node can move a title mention without changing its target.
  // Explicit mentions still determine live access when their snapshots are detached.
  return prior.length === next.length && prior.every((ref, i) =>
    sameRef(ref, next[i]) && (field === 'title' || (ref.start === next[i].start && ref.end === next[i].end)) &&
    isDetached(ref, before.context) === isDetached(ref, after.context))
}

function sameResultEvidence(before: Step['resultEvidence'], after: Step['resultEvidence']) {
  return before?.source === after?.source && before?.quote === after?.quote &&
    before?.note === after?.note && before?.failed === after?.failed
}

function sameChildNeeds(before: ChildNeed[] = [], after: ChildNeed[] = []) {
  if (before === after) return true
  if (before.length !== after.length) return false
  const keys = (needs: ChildNeed[]) => needs.map(need => JSON.stringify([
    need.kind, need.kind === 'source' ? undefined : need.target, need.reason, need.producerIds.toSorted(),
  ])).sort()
  const next = keys(after)
  return keys(before).every((key, i) => key === next[i])
}

function sameSet(before: string[], after: string[]) {
  if (before === after) return true
  const values = new Set(before)
  return values.size === new Set(after).size && after.every(value => values.has(value))
}

function sameContext(before: Step, after: Step) {
  const a = before.context, b = after.context
  const refs = a?.references ?? [], next = b?.references ?? []
  return a?.excludeEvidence === b?.excludeEvidence &&
    sameSet(a?.excludedPins ?? [], b?.excludedPins ?? []) &&
    sameSet(a?.excludedParents ?? [], b?.excludedParents ?? []) &&
    sameSet(a?.includedAncestors ?? [], b?.includedAncestors ?? []) &&
    refs.length === next.length && refs.every((ref, i) => sameRef(ref, next[i])) &&
    sameMentions(before, after, 'title') && sameMentions(before, after, 'instruction')
}

export function sameModelSettings(before?: ModelSettings, after?: ModelSettings) {
  if (!before || !after) return before === after
  return before.provider === after.provider && before.model === after.model && before.effort === after.effort &&
    before.serviceTier === after.serviceTier && before.cyberAccessProgram === after.cyberAccessProgram
}

function sameNodeModel(before: Step, after: Step, allowLegacyCopy: boolean) {
  // A canvas edit retires inherited copies. Undo can restore them. Neither changes a manual choice.
  if (allowLegacyCopy && ((before.inheritedModelSettings && !after.modelSettings) ||
    (after.inheritedModelSettings && !before.modelSettings))) return true
  return !!before.inheritedModelSettings === !!after.inheritedModelSettings &&
    sameModelSettings(before.modelSettings, after.modelSettings)
}

// Layout, titles and reported additions don't change the work. Reuse a
// result only when the task, direct inputs and every upstream task still match.
export function checkpointInputs(
  { graph: current, run }: Pick<CanvasDoc, 'graph' | 'run'>, after: Graph,
  preferences?: ModelPreferences, priorPreferences = preferences,
) {
  const before = run?.graph ?? current
  const approved = run?.agentNodeSettings === undefined ? priorPreferences : { agentNode: run.agentNodeSettings ?? undefined }
  const previous = reachable(before)
  const next = reachable(after)
  const nodes = new Map(previous.order.map(node => [node.id, node]))
  // Recovery compares against the approved run, which can predate a canvas choice and its Reset.
  // Check node-specific edits against the last saved graph as well.
  const saved = current === before ? nodes : new Map(current.nodes.map(node => [node.id, node]))
  const canvasChanged = !sameModelSettings(current.modelSettings, after.modelSettings)
  const stale = new Map(run?.nodes?.filter(node => node.status === 'stale').map(node => [node.nodeId, node]))
  const valid = new Set<string>()
  const changedModels = new Set<string>()
  for (const node of next.order) {
    const { id, instruction } = node
    const old = nodes.get(id)
    if (!old || old.instruction !== instruction) continue
    if (!sameResultEvidence(old.resultEvidence, node.resultEvidence)) continue
    if (!sameChildNeeds(old.needs, node.needs)) continue
    const priorChoice = saved.get(id)
    if (!priorChoice || !sameNodeModel(priorChoice, node, canvasChanged) ||
      (old !== priorChoice && !sameNodeModel(old, node, true))) continue
    if (!sameContext(old, node)) continue
    const inputs = next.parents.get(id)!
    const prior = previous.parents.get(id)!
    if (inputs.size !== prior.size || ![...inputs].every(parent => prior.has(parent) && valid.has(parent))) continue
    const priorModel = resolveModelSettings({ kind: 'node', graph: before, node: old, preferences: approved })
    const nextModel = resolveModelSettings({ kind: 'node', graph: after, node, preferences })
    // Undo can restore the old selection, never the discarded checkpoint.
    if (stale.has(id)) {
      if (stale.get(id)?.modelChanged) changedModels.add(id)
    } else if (sameModelSettings(priorModel, nextModel)) valid.add(id)
    else changedModels.add(id)
  }
  return { valid, changedModels }
}

export function progressAfterEdit(before: Graph, after: Graph, progress: Progress[]): Progress[] {
  if (!progress.length) return progress
  const { valid } = checkpointInputs({ graph: before }, after)
  return progress.filter(event => valid.has(event.nodeId))
}

type Checkpoints = Pick<CanvasDoc, 'progress' | 'run'>

// The editor and disk recovery retire the same results, including build
// decisions for waiting children that have no worker checkpoint yet.
export function retainCheckpoints<T extends Checkpoints>(doc: T, { valid, changedModels }: ReturnType<typeof checkpointInputs>): T {
  const { run } = doc
  const progress = doc.progress.filter(event => valid.has(event.nodeId))
  if (!run || (!run.nodes?.some(node => !valid.has(node.nodeId)) &&
    !run.buildDecisions?.some(decision => !valid.has(decision.childId)))) {
    return progress.length === doc.progress.length ? doc : { ...doc, progress }
  }
  const nodes = run.nodes?.map(node => {
    if (valid.has(node.nodeId)) return node
    const { modelChanged, ...rest } = node
    // A recorded attempt can still be retried with a new inherited model.
    // Never reuse its output or handoff, or grant Retry to an untouched task.
    const retryable = changedModels.has(node.nodeId) && node.attemptIds.length &&
      (node.status === 'stale' ? modelChanged : doc.progress.some(p => p.nodeId === node.nodeId))
    return { ...rest, status: 'stale' as const, ...(retryable && { modelChanged: true as const }) }
  })
  return { ...doc, progress, run: {
    ...run, nodes,
    pendingDecisions: run.pendingDecisions?.filter(d => valid.has(d.nodeId)),
    ...(run.buildDecisions && { buildDecisions: run.buildDecisions.filter(d => valid.has(d.childId)) }),
  } }
}

export function afterAgentModelChange<T extends Checkpoints & Pick<CanvasDoc, 'graph'>>(
  doc: T, before?: ModelSettings, after?: ModelSettings,
): T {
  if (sameModelSettings(before, after) || (!doc.run && !doc.progress.length) ||
    !doc.graph.nodes.some(node => node.agentCreated)) return doc
  return retainCheckpoints(doc, checkpointInputs(doc, doc.graph, { agentNode: after }, { agentNode: before }))
}

export function retryAfterModelChange(run: CanvasDoc['run'], id: string) {
  return run?.nodes?.some(node => node.nodeId === id && node.modelChanged && node.attemptIds.length)
}

export function completedOutput(event?: Progress) {
  if (event?.status === 'completed' && event.output?.trim()) return event.output
}

// Only admission errors with a safe message may cross the external boundary.
export class RunReadinessError extends Error {
  constructor(message: string, readonly publicMessage = message) { super(message) }
}

// Match the editor's Resume choice before rechecking linked inputs. Those
// checks can subsequently discard checkpoints that are no longer reusable.
export function checkResume(graph: Graph, progress: Progress[]) {
  if (!hasPending(graph) && !canResume(runOrder(graph), new Map(progress.map(event => [event.nodeId, event])))) {
    throw new RunReadinessError('Nothing to resume. Start a new run instead.')
  }
}

export function prepareRun(graph: Graph, progress: Progress[], mode: RunMode, priorRun?: CanvasDoc['run']) {
  if (hasPending(graph)) throw new RunReadinessError('Review all pending nodes before running this canvas.')
  const plan = reachable(graph)
  if (!plan.order.length) {
    if (plan.unavailableProducer.size) throw new RunReadinessError('Choose a Start Node that reaches all its required producers.')
    if (graph.nodes.some(node => node.rejected)) throw new RunReadinessError('Accept the Start Node or choose another before running.')
    throw new RunReadinessError('Add a Start Node before running the graph.')
  }
  if (mode !== 'run' && mode !== 'resume' && (!mode || typeof mode.retry !== 'string')) {
    throw new Error('Unknown run mode.')
  }
  const retry = typeof mode === 'object' ? mode.retry : undefined
  const previous = new Map(progress.map(event => [event.nodeId, event]))
  const outputs = new Map<string, string>()
  const retained: Progress[] = []
  const pending: Step[] = []
  for (const node of plan.order) {
    // A completion without its result cannot satisfy a dependency or
    // preserve any descendants that used that result.
    const saved = previous.get(node.id)
    const output = completedOutput(saved)
    const event = saved?.status === 'completed' && !output ? undefined : saved
    const ready = [...plan.parents.get(node.id)!].every(parent => outputs.has(parent))
    if (node.id === retry && (!ready || (!event && !retryAfterModelChange(priorRun, node.id)))) {
      throw new RunReadinessError('Retry requires a previous attempt and completed upstream tasks.')
    }
    if (mode !== 'run' && node.id !== retry && event && ready && (retry !== undefined || output)) {
      retained.push(event)
      if (output) outputs.set(node.id, output)
    } else if (retry === undefined || node.id === retry) {
      if (!node.instruction.trim()) {
        throw new RunReadinessError(
          'Add instructions to ' + (node.title.trim() || 'the untitled node') + ' before running.',
          'Add instructions to every scheduled node before running.',
        )
      }
      // Resume schedules unfinished steps, retaining the last checkpoint even
      // if the run stops before this ready task starts again.
      if (mode === 'resume' && ready && event?.handoff) retained.push(event)
      pending.push(node)
    }
  }
  if (retry !== undefined && !pending.length) throw new RunReadinessError('Choose a reachable task to retry.')
  return { ...plan, retained, pending, outputs }
}

export function progressForRun(graph: Graph, progress: Progress[], mode: RunMode): Progress[] {
  return prepareRun(graph, progress, mode).retained
}

// The editor and runner use the same order. Within a layer, preserve document order
// even when connections were drawn in a different sequence.
export function graphOrder({ nodes, edges }: Graph): Step[] {
  const remaining = new Map<string, Set<string>>()
  const additions = new Set<string>()
  for (const { id, additionOf } of nodes) {
    if (additionOf !== undefined) additions.add(id)
    if (!id.trim() || remaining.has(id)) throw new Error('Each node needs a unique ID.')
    remaining.set(id, new Set())
  }
  for (const { source, target } of edges) {
    const parents = remaining.get(target)
    if (!parents || !remaining.has(source)) throw new Error('A connection points to a missing node.')
    if (parents.has(source)) throw new Error('Remove the duplicate connection.')
    if (additions.has(source)) throw new Error('An addition cannot be a dependency.')
    parents.add(source)
  }
  for (const { id, additionOf } of nodes) {
    if (additionOf === undefined) continue
    const parents = remaining.get(id)!
    if (parents.size !== 1 || !parents.has(additionOf)) {
      throw new Error('Each addition must be connected only to its original node.')
    }
  }
  const order: Step[] = []
  while (remaining.size) {
    const ready = nodes.filter(({ id }) => remaining.get(id)?.size === 0)
    if (!ready.length) throw new Error('Remove the cycle before running this graph.')
    for (const step of ready) {
      order.push(step)
      remaining.delete(step.id)
      for (const parents of remaining.values()) parents.delete(step.id)
    }
  }
  return order
}
