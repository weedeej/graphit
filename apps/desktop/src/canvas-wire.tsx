import { useId } from 'react'
import { BaseEdge, EdgeLabelRenderer, getBezierPath, type Edge, type EdgeProps } from '@xyflow/react'
import { X } from 'lucide-react'
import { ConnectionStatus, type WireStatus } from './connection-status'
import './canvas-wire.css'

export type Wire = Edge<{ remove: () => void; status?: WireStatus }, 'wire'>

type WireState = {
  selected: boolean; active: boolean; disconnected: boolean; blocked: boolean
  sourceStart: boolean; completed: boolean; targetSelected: boolean; targetCompleted: boolean
}

export function wireAppearance(state: WireState) {
  const emphasis = state.selected ? 'var(--focus)' : state.blocked ? 'var(--amber)'
    : state.disconnected ? 'var(--outline)' : state.targetSelected ? 'var(--focus)' : undefined
  const source = state.sourceStart ? 'var(--accent)' : state.completed ? 'var(--green)' : 'var(--wire)'
  const target = state.active ? 'var(--accent)' : state.targetCompleted ? 'var(--green)' : 'var(--wire)'
  return {
    style: {
      color: emphasis ?? source,
      stroke: emphasis ?? target,
      strokeWidth: state.selected ? 3 : 2.4,
      strokeDasharray: state.disconnected ? '5 5' : undefined,
    },
  }
}

export function Connection({ selected, animated, data, style, ...props }: EdgeProps<Wire>) {
  const gradient = useId()
  const { sourceX, sourceY, targetX, targetY } = props
  const [path, x, y] = getBezierPath(props)
  const offsetPath = 'path("' + path + '")'
  const blend = style?.color !== style?.stroke
  const stroke = blend ? 'url(#' + gradient + ')' : style?.stroke
  // Flank a running branch with two fine curves sharing the exact same ports.
  const spread = Math.min(9, (targetX - sourceX) / 2)
  return (
    <>
      {blend && (
        <defs>
          <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1={sourceX} y1={sourceY} x2={targetX} y2={targetY}>
            <stop stopColor={style?.color} />
            <stop offset="1" stopColor={style?.stroke} />
          </linearGradient>
        </defs>
      )}
      {animated && spread > 0 && sourceY !== targetY && (
        <g fill="none" stroke={stroke} strokeWidth={1.3} opacity={0.8} pointerEvents="none">
          {[x - spread, x + spread].map((control, i) => (
            <path key={i} d={`M${sourceX},${sourceY} C${control},${sourceY} ${control},${targetY} ${targetX},${targetY}`} />
          ))}
        </g>
      )}
      <BaseEdge id={props.id} path={path} style={{ ...style, stroke }} />
      <polyline className="wire-arrow" style={{ offsetPath }} points="-4,-5 2.5,0 -4,5" stroke={style?.stroke} />
      {animated && !selected && !data?.status && (
        <g className="wire-progress" style={{ offsetPath }} pointerEvents="none">
          <circle r={13} fill="var(--halo)" />
          <circle r={5.8} fill="var(--accent)" stroke="var(--panel)" strokeWidth={1.7} />
        </g>
      )}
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
