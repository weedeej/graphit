import { MiniMap, MiniMapNode, useStore, type MiniMapNodeProps, type Node, type Viewport } from '@xyflow/react'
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

function MapNode(props: MiniMapNodeProps) {
  if (props.style?.visibility === 'hidden') return null
  // A group's origin stays fixed during member drags. Only its outline moves.
  const translate = props.style?.translate
  return translate ? <g style={{ translate }}><MiniMapNode {...props} /></g> : <MiniMapNode {...props} />
}

const margin = 15 // React Flow panel margin
const aspect = 16 / 9
export type MapPlacement = { position: 'top-left' | 'top-right'; maxWidth: number }

// Limit the map at fit time only. Resizing it under a pan or wheel gesture
// would change the target and the scale used to interpret that gesture.
export function fittedMap(nodes: Node[], view: Viewport, panelWidth: number, panelHeight: number): MapPlacement {
  let left = miniMapSize(panelWidth, panelHeight).width
  let right = left
  for (const node of nodes) {
    const x = view.x + node.position.x * view.zoom
    const end = x + (node.width ?? 0) * view.zoom
    const above = (view.y + node.position.y * view.zoom - 2 * margin) * aspect
    left = Math.min(left, Math.max(x - 2 * margin, above))
    right = Math.min(right, Math.max(panelWidth - end - 2 * margin, above))
  }
  return left > right ? { position: 'top-left', maxWidth: left } : { position: 'top-right', maxWidth: right }
}

export function miniMapSize(w: number, h: number, maxWidth = Infinity) {
  const width = Math.floor(Math.min(200, w / 3, h / 2, maxWidth))
  return { width, height: Math.round(width / aspect), margin }
}

export function CanvasMiniMap({ onAdjust, placement }: { onAdjust: () => void; placement?: MapPlacement }) {
  const size = useStore(s => miniMapSize(s.width, s.height, placement?.maxWidth), (a, b) => a.width === b.width)
  if (!size.width) return null

  // MiniMap changes the viewport programmatically, without a source event in onMoveStart.
  return (
    <div onPointerDownCapture={onAdjust} onWheelCapture={onAdjust}>
      <MiniMap
        className="canvas-minimap" position={placement?.position ?? 'top-right'} style={size}
        nodeClassName={nodeClass} nodeComponent={MapNode}
        maskStrokeColor="var(--focus)" maskStrokeWidth={1} pannable zoomable
      />
    </div>
  )
}
