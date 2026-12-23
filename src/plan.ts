import type { Graph, Step } from './shared'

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
