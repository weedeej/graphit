import type { Graph, Step } from './shared'

// The editor and runner use the same order. Within a layer, preserve document order
// even when connections were drawn in a different sequence.
export function executionOrder({ nodes, edges }: Graph): Step[] {
  const remaining = new Map<string, Set<string>>()
  for (const { id } of nodes) {
    if (!id.trim() || remaining.has(id)) throw new Error('Each node needs a unique ID.')
    remaining.set(id, new Set())
  }
  for (const { source, target } of edges) {
    const parents = remaining.get(target)
    if (!parents || !remaining.has(source)) throw new Error('A connection points to a missing node.')
    if (parents.has(source)) throw new Error('Remove the duplicate connection.')
    parents.add(source)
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
