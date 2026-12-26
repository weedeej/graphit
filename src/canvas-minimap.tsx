import { MiniMap, MiniMapNode, useStore, type MiniMapNodeProps, type Node } from '@xyflow/react'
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
  // A group's origin stays fixed during member drags. Only its outline moves.
  const translate = props.style?.translate
  return translate ? <g style={{ translate }}><MiniMapNode {...props} /></g> : <MiniMapNode {...props} />
}

export function CanvasMiniMap({ onAdjust }: { onAdjust: () => void }) {
  const width = useStore(s => Math.floor(Math.min(200, s.width / 3, s.height / 2)))
  if (!width) return null

  // MiniMap changes the viewport programmatically, without a source event in onMoveStart.
  return (
    <div onPointerDownCapture={onAdjust} onWheelCapture={onAdjust}>
      <MiniMap
        className="canvas-minimap" position="top-right" style={{ width, height: Math.round(width * 9 / 16) }}
        nodeClassName={nodeClass} nodeComponent={MapNode}
        maskStrokeColor="var(--focus)" maskStrokeWidth={1} pannable zoomable
      />
    </div>
  )
}
