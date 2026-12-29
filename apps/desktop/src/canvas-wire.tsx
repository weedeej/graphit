import { BaseEdge, EdgeLabelRenderer, getBezierPath, type Edge, type EdgeProps } from '@xyflow/react'
import { X } from 'lucide-react'
import { ConnectionStatus, type WireStatus } from './connection-status'

export type Wire = Edge<{ remove: () => void; status?: WireStatus }, 'wire'>

type WireState = { selected: boolean; active: boolean; disconnected: boolean; blocked: boolean; completed: boolean }

export function wireAppearance({ selected, active, disconnected, blocked, completed }: WireState) {
  const color = selected || active ? 'var(--focus)' : blocked ? 'var(--amber)'
    : completed ? 'var(--green)' : disconnected ? 'var(--outline)' : 'var(--wire)'
  return {
    style: { stroke: color, strokeWidth: selected || active ? 2.6 : 2, strokeDasharray: disconnected ? '5 5' : undefined },
  }
}

export function Connection({ selected, data, style, ...props }: EdgeProps<Wire>) {
  const targetX = props.targetX - 5
  const [path, x, y] = getBezierPath({ ...props, targetX })
  return (
    <>
      <BaseEdge id={props.id} path={path} style={style} />
      {/* Every input faces left. A real arrow gives even horizontal edges visible bounds. */}
      <polygon className="wire-arrow" transform={`translate(${targetX} ${props.targetY})`} points="-5,-4 0,0 -5,4"
        fill={style?.stroke} stroke={style?.stroke} strokeLinejoin="round" />
      {data?.status && <ConnectionStatus x={x} y={y} status={data.status} />}
      {selected && (
        <EdgeLabelRenderer>
          <button
            className={'disconnect nodrag nopan' + (data?.status ? ' with-status' : '')}
            style={{ transform: 'translate(-50%, -50%) translate(' + x + 'px,' + y + 'px)' }}
            aria-label="Remove connection" title="Remove connection"
            onClick={event => {
              // The label portal bubbles to the edge, which would reselect it over the dependent.
              event.stopPropagation()
              data?.remove()
            }}
          >
            <X size={16} />
          </button>
        </EdgeLabelRenderer>
      )}
    </>
  )
}
