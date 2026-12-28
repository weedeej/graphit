import type { WireStatus } from './connection-status'
import { progressForRun, type runPath, upstreamOf } from './plan'
import type { Edge, Graph, Progress } from './shared'

type TracePath = Pick<ReturnType<typeof runPath>, 'order' | 'parents' | 'blocked'>
type TraceContext = {
  graph: Graph
  events: ReadonlyMap<string, Progress>
  statuses: ReadonlyMap<Edge, WireStatus>
  locked?: boolean
}

function clearedByRetry(selectedId: string, { graph, events, locked }: TraceContext) {
  if (locked || !events.has(selectedId)) return
  try {
    const retained = progressForRun(graph, [...events.values()], { retry: selectedId })
    const cleared = new Set(events.keys())
    for (const { nodeId } of retained) cleared.delete(nodeId)
    return cleared
  } catch {
    // Leave validation messages to the actual retry.
    return
  }
}

function blockingInputs({ parents, blocked }: TracePath, selectedId: string, { graph, events }: TraceContext) {
  const steps = blocked.has(selectedId) ? new Map(graph.nodes.map(step => [step.id, step])) : undefined
  const branch = new Set([selectedId])
  const waiting = new Map<string, Set<string>>()
  for (const target of branch) {
    const inputs = parents.get(target)
    const status = events.get(target)?.status
    if (!inputs || status === 'running' || status === 'completed') continue
    const outstanding = new Set<string>()
    if (steps) {
      const step = steps.get(target)!
      if (step.rejected) continue
      for (const source of inputs) if (blocked.has(source)) outstanding.add(source)
      // A declared producer before Start is required even though it isn't a run parent.
      for (const need of step.needs ?? []) {
        for (const source of need.producerIds) if (!inputs.has(source)) outstanding.add(source)
      }
    } else if (!status) {
      for (const source of inputs) if (events.get(source)?.status !== 'completed') outstanding.add(source)
    }
    // A stopped or failed checkpoint can still be waiting on its runtime wire alone.
    waiting.set(target, outstanding)
    for (const source of outstanding) branch.add(source)
  }
  return { branch, waiting }
}

export function dependencyTrace(path: TracePath, selectedId: string | undefined, context?: TraceContext) {
  if (!selectedId) return
  const { order, parents, blocked } = path
  const ancestors = upstreamOf(order, parents)
  const upstream = ancestors.get(selectedId)
  const hasProgress = context && upstream && [...upstream].some(id => context.events.has(id))
  const blockers = context && (blocked.has(selectedId) || hasProgress) ? blockingInputs(path, selectedId, context) : undefined
  if (!upstream && !blockers?.waiting.has(selectedId)) return

  const cleared = context && clearedByRetry(selectedId, context)
  const blockerClass = upstream ? 'trace-upstream trace-blocker' : 'trace-blocker'
  const downstream = (id: string) => ancestors.get(id)?.has(selectedId)
  // Blocked targets remain in parents, but only live tasks have an ancestry entry.
  const liveInput = ({ source, target }: Edge) => ancestors.has(target) && parents.get(target)!.has(source)
  function isBlocker(edge: Edge) {
    const outstanding = blockers?.waiting.get(edge.target)
    if (!outstanding || !context) return false
    if (outstanding.size) return outstanding.has(edge.source)
    // A shared build/restart mark may sit on a finished sibling before the join is ready.
    return context.statuses.has(edge) && liveInput(edge)
  }

  function nodeTrace(id: string) {
    if (id === selectedId) return
    if (blockers?.branch.has(id)) return blockerClass
    if (upstream?.has(id)) return 'trace-upstream'
    return downstream(id) ? 'trace-downstream' : 'trace-unrelated'
  }

  return {
    isBlocker,
    nodeClass(id: string) {
      const trace = nodeTrace(id)
      if (!cleared?.has(id)) return trace
      return trace ? trace + ' trace-retry' : 'trace-retry'
    },
    edgeClass(edge: Edge) {
      const { source, target } = edge
      if (isBlocker(edge)) return blockerClass
      if (!liveInput(edge)) return 'trace-unrelated'
      if (target === selectedId || upstream?.has(target)) return 'trace-upstream'
      if (source === selectedId || downstream(source)) return 'trace-downstream'
      return 'trace-unrelated'
    },
  }
}
