import { Handle, Position, type Node, type NodeHandle, type NodeProps } from '@xyflow/react'
import { ChevronDown, ChevronRight, Group, Ungroup } from 'lucide-react'
import './canvas-group-node.css'

export const groupPadding = 16
export const groupHeaderHeight = 32
const handleSize = 12

export function collapsedGroupHeight(portCount: number) {
  return Math.max(groupHeaderHeight + 2 * groupPadding, (portCount + 1) * 20)
}

// Share these bounds with React Flow so it can route wires on the same render as the toggle.
export function groupHandles(inputs: readonly string[], outputs: readonly string[], width: number, height: number) {
  function side(ids: readonly string[], type: 'target' | 'source'): NodeHandle[] {
    return ids.map((id, index) => ({
      id, type, position: type === 'target' ? Position.Left : Position.Right,
      x: (type === 'target' ? 0 : width) - handleSize / 2,
      y: (index + 1) * height / (ids.length + 1) - handleSize / 2,
      width: handleSize, height: handleSize,
    }))
  }
  return [...side(inputs, 'target'), ...side(outputs, 'source')]
}

export type CanvasGroupNode = Node<{
  label: string
  collapsed: boolean
  hasSelection: boolean
  handles: NodeHandle[]
  onToggle: () => void
  onUngroup: () => void
}, 'canvasGroup'>

export function CanvasGroup({ data }: NodeProps<CanvasGroupNode>) {
  const { label, collapsed, hasSelection, handles, onToggle, onUngroup } = data
  const toggle = collapsed ? 'Expand group' : 'Collapse group'
  const Chevron = collapsed ? ChevronRight : ChevronDown
  return (
    <div className={'canvas-group' + (collapsed ? ' collapsed' : '') + (collapsed && hasSelection ? ' selected' : '')}
      role="group" aria-label={label}>
      <div className="canvas-group-controls nodrag nopan nokey" style={{ height: collapsed ? '100%' : groupHeaderHeight }}
        onClick={event => event.stopPropagation()}>
        <button type="button" className="canvas-group-toggle" title={toggle} aria-label={toggle}
          aria-expanded={!collapsed} onClick={onToggle}>
          <Chevron /><span title={label}>{label}</span>
        </button>
        <button type="button" title="Ungroup" aria-label="Ungroup" onClick={onUngroup}><Ungroup /></button>
      </div>
      {collapsed && handles.map(({ id, type, position, x, y, width, height }) => (
        <Handle key={id} id={id} type={type} position={position}
          isConnectable={false} isConnectableStart={false} isConnectableEnd={false}
          style={{ left: x, top: y, width, height }} />
      ))}
    </div>
  )
}

export function GroupSelectionButton({ onGroup }: { onGroup: () => void }) {
  return (
    <button type="button" className="group-selection nokey" title="Group selected nodes"
      aria-label="Group selected nodes" onClick={onGroup}><Group /></button>
  )
}
