import { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useViewport } from '@xyflow/react'
import { CircleAlert, Hammer, RotateCcw } from 'lucide-react'
import type { BuildDecision } from './build-needs'
import type { Edge, Graph } from './shared'
import './connection-status.css'

const labels = {
  build: 'Build required', building: 'Building', failed: 'Build failed',
  anticipated: 'Restart anticipated', confirmed: 'Restart confirmed', restarting: 'Restarting',
}
type State = keyof typeof labels
const icons = { build: Hammer, restart: RotateCcw, failure: CircleAlert, runtimeFailure: CircleAlert }
type Kind = keyof typeof icons
type Mark = { state: State; reasons: Set<string> }
export type WireStatus = { child: string; marks: Map<Kind, Mark> }

function childName(graph: Graph, numbers: Map<string, number>, id: string) {
  const title = graph.nodes.find(node => node.id === id)?.title.trim()
  if (title && !graph.nodes.some(node => node.id !== id && node.title.trim() === title)) return title
  const number = numbers.get(id)
  return (number ? number + '. ' : '') + (title || 'Untitled node')
}

function mergeMark({ marks }: WireStatus, kind: Kind, state: State, reason: string) {
  const mark = marks.get(kind) ?? { state, reasons: new Set<string>() }
  if (state === 'restarting' || state === 'building' || (state === 'confirmed' && mark.state === 'anticipated')) {
    mark.state = state
  }
  mark.reasons.add(reason)
  marks.set(kind, mark)
}

export function connectionStatuses(graph: Graph, numbers: Map<string, number>, decisions?: BuildDecision[]) {
  const statuses = new Map<Edge, WireStatus>()
  const restarts = new Map<string, Edge>()
  for (const { childId, need, state, reason, build } of decisions ?? []) {
    if (need.kind === 'source' || state === 'declared' || state === 'satisfied' || state === 'waiting') continue
    const kind = state === 'failed' ? (need.kind === 'runtime' ? 'runtimeFailure' : 'failure')
      : state === 'build' || state === 'building' ? 'build' : 'restart'
    // Pick a real producer link once, even when several capabilities share the replacement at a join.
    let edge = graph.edges.find(link => link.target === childId && need.producerIds.includes(link.source))
    if (!edge) continue
    if (kind === 'restart') {
      const key = JSON.stringify([childId, build?.target, build?.inputKey, build?.packaged, build?.path])
      edge = restarts.get(key) ?? edge
      restarts.set(key, edge)
    }
    const status = statuses.get(edge) ?? { child: childName(graph, numbers, childId), marks: new Map<Kind, Mark>() }
    mergeMark(status, kind, state, reason)
    statuses.set(edge, status)
  }
  return statuses
}

function Tooltip({ id, anchor, child, reasons }: {
  id: string; anchor: HTMLElement; child: string; reasons: Set<string>
}) {
  const ref = useRef<HTMLDivElement>(null)
  // A foreignObject can't anchor a top-layer popover. Follow its screen bounds as the viewport moves.
  useViewport()
  useLayoutEffect(() => {
    const box = anchor.getBoundingClientRect()
    const tip = ref.current!
    const left = box.left + (box.width - tip.offsetWidth) / 2
    const above = box.top - tip.offsetHeight - 6
    tip.style.left = Math.max(8, Math.min(left, innerWidth - tip.offsetWidth - 8)) + 'px'
    tip.style.top = (above >= 0 ? above : box.bottom + 6) + 'px'
  })
  return createPortal(
    <div id={id} ref={ref} role="tooltip" className="wire-tooltip">
      <strong>{child}</strong>
      {[...reasons].map(reason => <div key={reason}>{reason}</div>)}
    </div>,
    document.body,
  )
}

function Indicator({ kind, child, mark: { state, reasons } }: { kind: Kind; child: string; mark: Mark }) {
  const id = useId()
  const [anchor, setAnchor] = useState<HTMLElement>()
  const Icon = icons[kind]
  const label = kind === 'runtimeFailure' ? 'Runtime failed' : labels[state]
  return (
    <>
      <span className={'wire-mark ' + state} role="img" tabIndex={0}
        aria-label={label + ' for ' + child} aria-describedby={anchor ? id : undefined}
        onPointerEnter={event => setAnchor(event.currentTarget)}
        onPointerLeave={event => { if (!event.currentTarget.matches(':focus')) setAnchor(undefined) }}
        onFocus={event => setAnchor(event.currentTarget)}
        onBlur={event => { if (!event.currentTarget.matches(':hover')) setAnchor(undefined) }}
        onKeyDown={event => { if (event.key === 'Escape') setAnchor(undefined) }}>
        <Icon />
      </span>
      {anchor && <Tooltip id={id} anchor={anchor} child={child} reasons={reasons} />}
    </>
  )
}

export function ConnectionStatus({ x, y, status }: { x: number; y: number; status: WireStatus }) {
  return (
    <foreignObject x={x} y={y} className="wire-status">
      <div className="wire-marks nodrag nopan">
        {[...status.marks].map(([kind, mark]) => <Indicator key={kind} kind={kind} child={status.child} mark={mark} />)}
      </div>
    </foreignObject>
  )
}
