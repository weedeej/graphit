import type { ChildNeed } from './child-needs'
import { isAutomaticSelection } from './model-preferences'
import { isDetached, sameRef } from './node-context'
import {
  hasPending, type Activity, type Graph, type ModelSettings, type Progress, type RunMode, type Step,
} from './shared'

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

// History belongs to the task, even if its result is stale or it's no longer reachable.
export function activityAfterEdit(graph: Graph, activity: Activity[]): Activity[] {
  if (!activity.length) return activity
  const tasks = new Set(graph.nodes.filter(node => node.additionOf === undefined).map(node => node.id))
  return activity.filter(item => tasks.has(item.nodeId))
}

export function settledActivity(activity: Activity[]): Activity[] {
  return activity.map(item => item.status === 'running' ? { ...item, status: undefined } : item)
}

export function interruptProgress(event: Progress): Progress {
  if (event.status !== 'running') return event
  const stopped: Progress = { ...event, status: 'stopped' }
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
  // Explicit mentions still determine live access when their snapshots are detached.
  return prior.length === next.length && prior.every((ref, i) =>
    sameRef(ref, next[i]) && ref.start === next[i].start && ref.end === next[i].end &&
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

function sameSet(before?: string[], after?: string[]) {
  if (before === after) return true
  if (!before || !after) return false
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

function sameSelection(before: Step, after: Step) {
  const automatic = isAutomaticSelection(after)
  if (automatic !== isAutomaticSelection(before)) return false
  if (automatic && after.inheritedModelSettings !== undefined) {
    return sameModelSettings(before.inheritedModelSettings ?? undefined, after.inheritedModelSettings ?? undefined)
  }
  return sameModelSettings(before.modelSettings, after.modelSettings)
}

function sameModelSettings(before?: ModelSettings, after?: ModelSettings) {
  return before?.provider === after?.provider && before?.model === after?.model && before?.effort === after?.effort &&
    before?.serviceTier === after?.serviceTier && before?.cyberAccessProgram === after?.cyberAccessProgram
}

// Undo and redo can target snapshots from before dispatch matched a preference.
// Carry the checkpoint's match over the same task and original selection. A
// direct Reset, even to a blank selection, still goes through normal editing.
export function restoreCheckpointModels(current: Graph, snapshot: Graph, progress: Progress[]): Graph {
  if (!progress.length) return snapshot
  const attempts = new Set(progress.map(event => event.nodeId))
  const matches = new Map(current.nodes.filter(node =>
    attempts.has(node.id) && node.inheritedModelSettings !== undefined && isAutomaticSelection(node)
  ).map(node => [node.id, node]))
  if (!matches.size) return snapshot
  const nodes = snapshot.nodes.map(node => {
    const match = matches.get(node.id)
    if (!match || node.title !== match.title || node.instruction !== match.instruction || !sameSelection(node, match)) return node
    return { ...node, modelSettings: match.modelSettings, inheritedModelSettings: match.inheritedModelSettings }
  })
  return { ...snapshot, nodes }
}

// Layout, canvas names and reported additions don't change the work. Reuse a
// result only when the task, direct inputs and every upstream task still match.
export function progressAfterEdit(before: Graph, after: Graph, progress: Progress[]): Progress[] {
  if (!progress.length) return progress
  const previous = reachable(before)
  const next = reachable(after)
  const nodes = new Map(previous.order.map(node => [node.id, node]))
  const valid = new Set<string>()
  for (const node of next.order) {
    const { id, title, instruction } = node
    const old = nodes.get(id)
    if (!old || old.title !== title || old.instruction !== instruction) continue
    if (old.restartApp !== node.restartApp || old.peerRestart !== node.peerRestart) continue
    if (!sameResultEvidence(old.resultEvidence, node.resultEvidence)) continue
    if (!sameChildNeeds(old.needs, node.needs)) continue
    if (!sameSet(old.writeScope, node.writeScope)) continue
    // Rematching a preference at dispatch must not erase the attempt being retried.
    if (!sameSelection(old, node)) continue
    if (!sameContext(old, node)) continue
    const inputs = next.parents.get(id)!
    const prior = previous.parents.get(id)!
    if (inputs.size === prior.size && [...inputs].every(parent => prior.has(parent) && valid.has(parent))) {
      valid.add(id)
    }
  }
  return progress.filter(event => valid.has(event.nodeId))
}

export function prepareRun(graph: Graph, progress: Progress[], mode: RunMode, continuingRetry = false) {
  if (hasPending(graph)) throw new Error('Review all pending nodes before running this canvas.')
  const plan = reachable(graph)
  if (!plan.order.length) {
    if (plan.unavailableProducer.size) throw new Error('Choose a Start Node that reaches all its required producers.')
    if (graph.nodes.some(node => node.rejected)) throw new Error('Accept the Start Node or choose another before running.')
    throw new Error('Add a Start Node before running the graph.')
  }
  if (mode !== 'run' && mode !== 'resume' && (!mode || typeof mode.retry !== 'string')) {
    throw new Error('Unknown run mode.')
  }
  const retry = typeof mode === 'object' ? mode.retry : undefined
  const previous = new Map(progress.map(event => [event.nodeId, event]))
  const completed = new Set<string>()
  const retained: Progress[] = []
  const pending: Step[] = []
  for (const node of plan.order) {
    const event = previous.get(node.id)
    const ready = [...plan.parents.get(node.id)!].every(parent => completed.has(parent))
    if (node.id === retry && (!event || !ready)) {
      throw new Error('Retry requires a previous attempt and completed upstream tasks.')
    }
    if (mode !== 'run' && node.id !== retry && event && ready && (retry !== undefined || event.status === 'completed')) {
      retained.push(event)
      if (event.status === 'completed') completed.add(node.id)
    } else if (retry === undefined || node.id === retry) {
      if (!node.instruction.trim()) {
        throw new Error('Add instructions to ' + (node.title.trim() || 'the untitled node') + ' before running.')
      }
      // Resume schedules unfinished steps, retaining the last checkpoint even
      // if the run stops before this ready task starts again.
      // A new Retry starts fresh. Continuing the interrupted Retry still owns
      // only this task and must not repeat its completed turns.
      if ((mode === 'resume' || (continuingRetry && node.id === retry)) && ready && event?.handoff) retained.push(event)
      pending.push(node)
    }
  }
  if (retry !== undefined && !pending.length) throw new Error('Choose a reachable task to retry.')
  return { ...plan, retained, pending }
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
