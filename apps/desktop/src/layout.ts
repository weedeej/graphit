import { graphOrder } from './plan'
import type { Graph } from './shared'

export const width = 300
export const height = 140

// Match the spacing of the built-in graph.
export const columnSpacing = 414
export const rowSpacing = 256

type Cell = {
  index: number
  parents: Cell[]
  children: Cell[]
  column: number
  row: number
}

function center(cells: Cell[]) {
  return cells.length ? cells.reduce((sum, cell) => sum + cell.row, 0) / cells.length : 0
}

function arrangeComponent(cells: Set<Cell>, top: number) {
  const columns: Cell[][] = []
  for (const cell of cells) {
    const column = columns[cell.column] ??= []
    column.push(cell)
  }
  const reserved = columns.map(() => new Set<number>())
  let first = 0
  let last = 0
  for (const [x, column] of columns.entries()) {
    // Order branches by their parents. Favor straight connections across skipped columns.
    for (const cell of column) {
      const distant = cell.parents.filter(parent => parent.column + 1 < x)
      cell.row = center(distant.length ? distant : cell.parents)
    }
    column.sort((a, b) => a.row - b.row || a.index - b.index)
    let row = Math.round(center(column) * 2) / 2 - (column.length - 1) / 2
    for (const cell of column) {
      while (reserved[x].has(row)) row++
      cell.row = row++
      first = Math.min(first, cell.row)
      last = Math.max(last, cell.row)
      // Leave the source's row clear until its last outgoing connection.
      const end = cell.children.reduce((max, child) => Math.max(max, child.column), x)
      for (let i = x + 1; i < end; i++) reserved[i].add(cell.row)
    }
  }
  for (const cell of cells) cell.row += top - first
  return top + last - first + 1
}

export function arrangeGraph(graph: Graph): Graph {
  if (graph.nodes.length < 2) return graph
  const order = graphOrder(graph)
  const cells = new Map<string, Cell>()
  graph.nodes.forEach(({ id }, index) => {
    cells.set(id, { index, parents: [], children: [], column: 0, row: 0 })
  })
  for (const { source, target } of graph.edges) {
    const parent = cells.get(source)!
    const child = cells.get(target)!
    parent.children.push(child)
    child.parents.push(parent)
  }
  for (const { id } of order) {
    const cell = cells.get(id)!
    for (const child of cell.children) child.column = Math.max(child.column, cell.column + 1)
  }

  // Stack independent components, then pack unconnected cards into a grid.
  const pending = new Set(cells.values())
  const isolated: Cell[] = []
  let top = 0
  for (const start of pending) {
    if (!start.parents.length && !start.children.length) {
      isolated.push(start)
      continue
    }
    const component = new Set([start])
    for (const cell of component) {
      pending.delete(cell)
      for (const neighbor of [...cell.parents, ...cell.children]) component.add(neighbor)
    }
    top = arrangeComponent(component, top)
  }
  const across = Math.ceil(Math.sqrt(isolated.length))
  isolated.forEach((cell, i) => {
    cell.column = i % across
    cell.row = top + Math.floor(i / across)
  })

  let changed = false
  const nodes = graph.nodes.map(node => {
    const { column, row } = cells.get(node.id)!
    const x = column * columnSpacing
    const y = row * rowSpacing
    if (node.x === x && node.y === y) return node
    changed = true
    return { ...node, x, y }
  })
  return changed ? { ...graph, nodes } : graph
}
