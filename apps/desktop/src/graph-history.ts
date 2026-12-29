import { normalizeCanvasGroups, type CanvasBase, type Graph } from './shared'

export type GraphHistory = { past: Graph[]; future: Graph[] }

export function historyStep({ graph, past, future }: GraphHistory & CanvasBase, back: boolean) {
  const next = back ? past.at(-1) : future.at(-1)
  if (!next) return
  return {
    graph: next,
    past: back ? past.slice(0, -1) : [...past, graph],
    future: back ? [...future, graph] : future.slice(0, -1),
  }
}

export function updatedGroups(doc: Required<CanvasBase>, { graph, groups = [] }: CanvasBase) {
  const visible = new Set(normalizeCanvasGroups(graph, doc.groups).map(group => group.id))
  const present = new Set(graph.nodes.map(node => node.id))
  const incoming = new Map(groups.map(group => [group.id, group]))
  const claimed = new Set(groups.flatMap(group => group.ids))
  const retained = doc.groups.flatMap(group => {
    const next = incoming.get(group.id)
    if (next) {
      incoming.delete(group.id)
      // The same frame can have different members in the submitted graph.
      const ids = [...next.ids]
      group.ids.forEach((id, index) => {
        if (!present.has(id)) ids.splice(index, 0, id)
      })
      return { ...next, ids }
    }
    // Only groups hidden by deletion can return on Undo. Regrouping takes precedence.
    return visible.has(group.id) || group.ids.some(id => claimed.has(id)) ? [] : group
  })
  return [...retained, ...incoming.values()]
}

// Keep field and canvas edits undoable without rolling back a review decision.
export function reviewedHistory(doc: GraphHistory, canvas: CanvasBase): GraphHistory {
  const reviewed = new Map(canvas.graph.nodes.filter(node => !node.pending).map(node => [node.id, node]))
  function keepDecision(graph: Graph): Graph {
    const nodes = graph.nodes.map(node => {
      const current = reviewed.get(node.id)
      if (!current || (!node.pending && node.rejected === current.rejected)) return node
      const { pending, rejected, ...task } = node
      return current.rejected ? { ...task, rejected: current.rejected } : task
    })
    return { ...graph, nodes }
  }
  return { past: doc.past.map(keepDecision), future: doc.future.map(keepDecision) }
}
