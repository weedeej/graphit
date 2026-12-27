import { useId, useLayoutEffect, useRef, type Ref } from 'react'
import { appRestartLabel, appRestartView } from './app-restart-view'
import type { RunState } from './run-state'
import type { Graph } from './shared'
import './node-restart-indicator.css'

export type RestartState = keyof typeof appRestartLabel

export function nodeRestarts(graph: Graph, run?: RunState) {
  const states = new Map<string, RestartState>()
  for (const step of graph.nodes) {
    const { intent, status } = appRestartView(step, run)
    if (intent.state !== 'none') states.set(step.id, status ?? intent.state)
  }
  return states
}

const captions = {
  possible: 'May restart app',
  requested: 'Restart app',
  pending: 'Restart pending',
  consumed: 'Restart used',
  failed: 'Restart failed',
}

export function RestartBadge({ state, ref }: { state: RestartState; ref?: Ref<HTMLSpanElement> }) {
  return (
    <span ref={ref} className="node-restart-indicator" data-state={state} role="img" aria-label={appRestartLabel[state]}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="1.5" y="2" width="21" height="16" rx="3" />
        <path d="M12 18v4m-4 0h8" />
        {state === 'requested' && <path d="M8 7.5A5 5 0 1 1 7.5 12M8 5v3h3" />}
        {state === 'possible' && <path d="M9 8a3 3 0 1 1 4.5 2.6Q12 11.4 12 12m0 2.5v.1" />}
        {state === 'pending' && <><circle cx="12" cy="10" r="5" /><path d="M12 7v3l2 1" /></>}
        {state === 'consumed' && <path d="m7.5 10 3 3 6-6" />}
        {state === 'failed' && <path d="m9 7 6 6m0-6-6 6" />}
      </svg>
      <span>{captions[state]}</span>
    </span>
  )
}

export function NodeRestartIndicator({ state }: { state: RestartState }) {
  const id = useId()
  const indicator = useRef<HTMLSpanElement>(null)
  const tooltip = useRef<HTMLSpanElement>(null)

  // Keep the existing card as the only tab stop and action for this status.
  useLayoutEffect(() => {
    const mark = indicator.current!
    const tip = tooltip.current!
    const card = mark.closest('.react-flow__node')!
    // React Flow's keyboard help takes precedence over aria-description.
    // Associate the status with that same card, retaining the generated help ID.
    const help = card.getAttribute('aria-describedby')
    card.setAttribute('aria-describedby', help ? id + ' ' + help : id)
    const controller = new AbortController()
    const { signal } = controller
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') hide() }
    const show = () => {
      tip.showPopover()
      window.addEventListener('keydown', escape, { signal })
    }
    const hide = () => {
      tip.hidePopover()
      window.removeEventListener('keydown', escape)
    }
    const leave = () => { if (!card.matches(':focus-visible')) hide() }
    const blur = () => { if (!mark.matches(':hover')) hide() }
    card.addEventListener('focus', show, { signal })
    card.addEventListener('blur', blur, { signal })
    card.addEventListener('click', hide, { signal })
    mark.addEventListener('pointerenter', show, { signal })
    mark.addEventListener('pointerleave', leave, { signal })
    return () => {
      controller.abort()
      if (help) card.setAttribute('aria-describedby', help)
      else card.removeAttribute('aria-describedby')
    }
  }, [id])

  return (
    <>
      <RestartBadge ref={indicator} state={state} />
      <span id={id} ref={tooltip} className="node-restart-tooltip wire-tooltip" role="tooltip" popover="manual">
        {appRestartLabel[state]}
      </span>
    </>
  )
}
