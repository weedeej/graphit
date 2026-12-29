import type { Node } from '@xyflow/react'
import type { CanvasGroupNode } from './canvas-group-node'
import type { Wire } from './canvas-wire'
import { cardGap } from './graph-edits'
import { height, width } from './layout'
import type { Step } from './shared'

type ViewportNode = Node<{ step: Step; start: boolean }, 'task'> | CanvasGroupNode
export type SubagentLayout = { placement: 'inside' | 'outside'; capacity: number }

// Match the tiles and gaps in the reference, including room for the selected
// ring and status badge. The inside row also has the card border and padding.
const outsideTile = 42
const outsidePitch = outsideTile + 18
const insidePitch = 32 + 22
const insideInset = 1 + 14
// Branches, tile and the larger of the selection ring or badge overhang.
export const subagentExtension = 40 + outsideTile + Math.max(7, 5 + 2)

// When the whole row cannot fit, reveal the button and its badge. The
// overflow button follows the last robot, where hidden selections are promoted.
export function subagentSlot({ placement, capacity }: SubagentLayout, count: number, index?: number) {
  const slots = Math.min(count, capacity)
  const lastRobot = count > capacity ? slots - 2 : slots - 1
  const slot = index === undefined ? slots - 1 : Math.min(index, lastRobot)
  const inset = placement === 'inside' ? insideInset : 0
  const size = placement === 'inside' ? insidePitch : outsidePitch
  const center = inset + (slot + 0.5) * (width - inset * 2) / slots
  return { left: center - size / 2, size }
}

function top(node: ViewportNode) {
  const { y } = node.position
  if (node.type !== 'task') return y
  // Match the labels that extend above the card in editor.css.
  if (node.data.start && node.ariaLabel?.toLowerCase() !== 'start node') return y - 16
  return node.data.step.pending ? y - 13 : y
}

function bottom(node: ViewportNode) {
  return node.position.y + (node.measured?.height ?? node.height ?? height)
}

function portY(node: ViewportNode, handleId?: string | null) {
  // Task ports stay at the original midpoint as cards grow. A collapsed
  // group exposes a distinct handle for each projected wire.
  const handle = handleId && node.handles?.find(h => h.id === handleId)
  return node.position.y + (handle ? handle.y + (handle.height ?? 0) / 2 : height / 2)
}

function wireObstacle(wire: Wire, source: ViewportNode, target: ViewportNode) {
  // Connection uses the outer edges of the 12px ports and a 5px arrowhead.
  const x0 = source.position.x + (source.measured?.width ?? source.width ?? width) + 6
  const x1 = target.position.x - 6 - 5
  const y0 = portY(source, wire.sourceHandle)
  const y1 = portY(target, wire.targetHandle)
  const dx = x1 - x0
  const dy = y1 - y0
  // React Flow's right-to-left ports have symmetric horizontal controls.
  // getBezierPath uses half the span for forward links and default curvature
  // 0.25 for reverse links. Only reverse links turn back along x.
  const offset = dx >= 0 ? dx / 2 : 0.25 * 25 * Math.sqrt(-dx)
  const xAt = (t: number) => x0 + dx * t * t * (3 - 2 * t) + 3 * offset * t * (1 - t) * (1 - 2 * t)
  const turn = dx < 0 ? (1 - Math.sqrt(1 - 2 * offset / (3 * offset - dx))) / 2 : 0
  const minX = dx < 0 ? xAt(1 - turn) : x0
  const maxX = dx < 0 ? xAt(turn) : x1
  // Invert y(t) = y0 + dy * t²(3 - 2t) to clip the curve to the row.
  function atY(y: number) {
    const fraction = Math.max(0, Math.min(1, (y - y0) / dy))
    return 0.5 + Math.sin(Math.asin(2 * fraction - 1) / 3)
  }

  // Reserve controls before selection, including the button below status marks.
  const x = (x0 + x1) / 2
  const y = (y0 + y1) / 2
  const marks = wire.data?.status?.marks.size ?? 0
  const size = 27
  const half = (marks * size + (marks - 1) * 4) / 2
  const removeY = marks ? y + size + 6 : y
  return (left: number, right: number, start: number, end: number) => {
    const control = (cy: number, radius: number) => x + radius > left && x - radius < right &&
      cy + size / 2 > start && cy - size / 2 < end
    if ((marks && control(y, half)) || (wire.selectable !== false && control(removeY, size / 2))) return true
    if (minX >= right || maxX <= left || Math.min(y0, y1) >= end || Math.max(y0, y1) <= start) return false
    if (!dy) return true
    const a = atY(dy > 0 ? start : end)
    const b = atY(dy > 0 ? end : start)
    const first = xAt(a)
    const last = xAt(b)
    const low = a < 1 - turn && 1 - turn < b ? minX : Math.min(first, last)
    const high = a < turn && turn < b ? maxX : Math.max(first, last)
    return low < right && high > left
  }
}

// The viewport list has absolute drag positions, measured cards and live group
// frames. Prepare the visible wires once for all rows on this render.
export function subagentLayout(viewportNodes: readonly ViewportNode[], wires: readonly Wire[]) {
  const byId = new Map(viewportNodes.map(node => [node.id, node]))
  const obstacles = wires.flatMap(wire => {
    const source = byId.get(wire.source)
    const target = byId.get(wire.target)
    return !wire.hidden && source && target ? [wireObstacle(wire, source, target)] : []
  })
  return (parentId: string, groupId?: string): SubagentLayout | undefined => {
    const parent = byId.get(parentId)
    if (!parent) return
    const left = parent.position.x
    const span = parent.measured?.width ?? parent.width ?? width
    const start = bottom(parent)
    const end = start + subagentExtension
    const inside = viewportNodes.some(node => {
      if (node === parent) return false
      if (node.id === groupId) return end + cardGap > bottom(node)
      const x = node.position.x
      const right = x + (node.measured?.width ?? node.width ?? width)
      return x < left + span + cardGap && right > left - cardGap && top(node) < end + cardGap && bottom(node) > start
    }) || obstacles.some(intersects => intersects(left, left + span, start, end))
    const slots = inside ? (span - 2 * insideInset) / insidePitch : span / outsidePitch
    return { placement: inside ? 'inside' : 'outside', capacity: Math.max(1, Math.floor(slots)) }
  }
}
