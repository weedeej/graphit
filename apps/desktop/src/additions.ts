import { columnSpacing, rowSpacing } from './layout'
import { additionKey, type Addition, type Graph } from './shared'

export function withAdditions(graph: Graph, sourceId: string, additions: Addition[]): Graph {
  const source = graph.nodes.find(node => node.id === sourceId)
  if (!source || source.additionOf !== undefined || !additions.length) return graph

  // A manually positioned card can straddle two rows in the next column.
  const x = source.x + columnSpacing
  const occupied = new Set<number>()
  const seen = new Set<string>()
  for (const node of graph.nodes) {
    if (node.additionOf === sourceId) seen.add(additionKey(node.title, node.instruction))
    if (Math.abs(node.x - x) >= columnSpacing) continue
    const row = (node.y - source.y) / rowSpacing
    occupied.add(Math.floor(row))
    occupied.add(Math.ceil(row))
  }

  const nodes = [...graph.nodes]
  const edges = [...graph.edges]
  let row = 0
  for (const addition of additions) {
    const title = addition.title.trim()
    const instruction = addition.description.trim()
    if (!title || !instruction) continue
    const key = additionKey(title, instruction)
    if (seen.has(key)) continue
    seen.add(key)

    // Try the source row first, then alternate below and above it.
    while (occupied.has(row)) row = row > 0 ? -row : 1 - row
    occupied.add(row)
    const id = crypto.randomUUID()
    nodes.push({ id, title, instruction, additionOf: sourceId, x, y: source.y + row * rowSpacing })
    edges.push({ source: sourceId, target: id })
  }
  return nodes.length === graph.nodes.length ? graph : { ...graph, nodes, edges }
}
