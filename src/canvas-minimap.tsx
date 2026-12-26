import {
  getBezierPath, MiniMap, MiniMapNode, Position, useInternalNode, useNodeConnections, useStore,
  type InternalNode, type MiniMapNodeProps, type Node, type NodeConnection, type Viewport,
} from '@xyflow/react'
import type { CanvasGroupNode } from './canvas-group-node'
import type { Progress, Step } from './shared'
import './canvas-minimap.css'

type Task = Node<{ step: Step; event?: Progress; waiting: boolean; dismiss?: () => void }, 'task'>

function nodeClass(node: Task | CanvasGroupNode) {
  if (node.type === 'canvasGroup') {
    if (!node.data.collapsed) return 'group'
    return node.data.hasSelection ? 'group collapsed selected' : 'group collapsed'
  }
  const { step, event, waiting, dismiss } = node.data
  if (step.additionOf) return dismiss ? 'pending' : ''
  if (step.pending) return 'pending'
  if (step.rejected) return 'rejected'
  return waiting ? 'waiting' : event?.status ?? ''
}

// Collapsed groups expose a separate handle for every visible wire.
function portY(node: InternalNode, handleId: string | null) {
  const port = handleId && node.handles?.find(handle => handle.id === handleId)
  return node.internals.positionAbsolute.y + (port
    ? port.y + (port.height ?? 0) / 2
    : (node.measured.height ?? node.height ?? 0) / 2)
}

function MapWire({ connection }: { connection: NodeConnection }) {
  const { source, target, sourceHandle, targetHandle, edgeId } = connection
  const from = useInternalNode(source)
  const to = useInternalNode(target)
  const edge = useStore(state => state.edgeLookup.get(edgeId))
  if (!edge || edge.hidden || !from || !to || from.hidden || to.hidden) return null
  const [path] = getBezierPath({
    sourceX: from.internals.positionAbsolute.x + (from.measured.width ?? from.width ?? 0),
    sourceY: portY(from, sourceHandle), sourcePosition: Position.Right,
    targetX: to.internals.positionAbsolute.x, targetY: portY(to, targetHandle), targetPosition: Position.Left,
  })
  return <path className={'map-wire' + (edge.selected ? ' selected' : '')} d={path} />
}

function MapNode(props: MiniMapNodeProps) {
  const outgoing = useNodeConnections({ id: props.id, handleType: 'source' })
  if (props.style?.visibility === 'hidden') return null
  // A group's origin stays fixed during member drags. Only its outline moves.
  const translate = props.style?.translate
  return (
    <g style={{ translate }}>
      {outgoing.map(connection => <MapWire key={connection.edgeId} connection={connection} />)}
      <MiniMapNode {...props} />
    </g>
  )
}

const margin = 24
const aspect = 136 / 80
export type MapPlacement = { position: 'bottom-right' | 'top-left' | 'top-right'; maxWidth: number }

export function mapPosition(panelWidth: number, placement?: MapPlacement) {
  if (placement?.position === 'top-left') return 'top-left'
  // The edit toolbar moves to the right in the compact layout in canvas-controls.css.
  return panelWidth < 744 ? 'top-right' : placement?.position ?? 'bottom-right'
}

// Limit the map at fit time only. Resizing it under a pan or wheel gesture
// would change the target and the scale used to interpret that gesture.
export function fittedMap(nodes: Node[], view: Viewport, panelWidth: number, panelHeight: number): MapPlacement {
  let left = miniMapSize(panelWidth, panelHeight).width
  let right = left
  let bottomRight = mapPosition(panelWidth) === 'bottom-right' ? right : 0
  for (const node of nodes) {
    const x = view.x + node.position.x * view.zoom
    const y = view.y + node.position.y * view.zoom
    const end = x + (node.measured?.width ?? node.width ?? 0) * view.zoom
    const bottom = y + (node.measured?.height ?? node.height ?? 0) * view.zoom
    const above = (y - 2 * margin) * aspect
    const beside = panelWidth - end - 2 * margin
    left = Math.min(left, Math.max(x - 2 * margin, above))
    right = Math.min(right, Math.max(beside, above))
    bottomRight = Math.min(bottomRight, Math.max(beside, (panelHeight - bottom - 2 * margin) * aspect))
  }
  if (bottomRight >= Math.max(left, right)) return { position: 'bottom-right', maxWidth: bottomRight }
  return left > right ? { position: 'top-left', maxWidth: left } : { position: 'top-right', maxWidth: right }
}

export function miniMapSize(w: number, h: number, maxWidth = Infinity) {
  const width = Math.floor(Math.min(136, w / 3, h / 2, maxWidth))
  return { width, height: Math.round(width / aspect), margin }
}

export function CanvasMiniMap({ onAdjust, placement }: { onAdjust: () => void; placement?: MapPlacement }) {
  const position = useStore(s => mapPosition(s.width, placement))
  const size = useStore(s => miniMapSize(s.width, s.height, placement?.maxWidth), (a, b) => a.width === b.width)
  if (!size.width) return null

  // MiniMap changes the viewport programmatically, without a source event in onMoveStart.
  return (
    <div onPointerDownCapture={onAdjust} onWheelCapture={onAdjust}>
      <MiniMap
        className="canvas-minimap" position={position} style={size}
        nodeClassName={nodeClass} nodeComponent={MapNode} nodeBorderRadius={32}
        maskStrokeColor="var(--outline)" maskStrokeWidth={1} pannable zoomable
      />
    </div>
  )
}
