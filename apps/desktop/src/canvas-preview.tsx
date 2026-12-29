import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { CompletedOutput } from './completed-output'
import { nodeResultPreviewText } from './node-result-preview'
import type { Progress } from './shared'

type Source = { card: HTMLElement; id: string; tracking: boolean }
type Point = { x: number; y: number }
const margin = 14

function position(rect: DOMRect, popup: HTMLElement, { x, y }: Point) {
  const width = popup.offsetWidth, height = popup.offsetHeight
  const left = x - rect.left + (rect.width < 661 ? -width / 2 : 12)
  const top = y - rect.top - height - 10
  const clamp = (value: number, limit: number) => Math.max(margin, Math.min(value, limit - margin))
  popup.style.transform = `translate3d(${clamp(left, rect.width - width)}px, ${clamp(top, rect.height - height)}px, 0)`
}

function strip(card: HTMLElement) {
  return card.parentElement?.querySelector('.subagent-row')?.getBoundingClientRect()
}

function inside(rect: DOMRect, { x, y }: Point) {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
}

function coversPath(card: HTMLElement, b: DOMRect) {
  const a = card.getBoundingClientRect()
  // At the top-right clamp the preview can sit entirely behind the card's
  // top and side edges. Crossing that rim must not restart tracking.
  return b.top >= a.top && b.left >= a.left && b.right <= a.right
}

function atClippedEdge(canvas: DOMRect, card: HTMLElement, popup: HTMLElement | null, { x, y }: Point) {
  // When zoom hides every approach above and beside the card, leave
  // the preview reachable from the exposed rim or its clamped bottom edge.
  const bottom = canvas.top + margin + (popup?.offsetHeight ?? 0)
  if (x >= canvas.left + margin && x <= canvas.right - margin && y >= bottom) return false
  const bounds = card.getBoundingClientRect()
  return bounds.left <= canvas.left && bounds.right >= canvas.right && bounds.top <= canvas.top
}

function nearby(card: HTMLElement, b: DOMRect, at: Point, pad: number) {
  const a = card.getBoundingClientRect()
  const { x, y } = at
  const row = strip(card)
  if (row && inside(row, at)) return false
  const cardX = x >= a.left - pad && x <= a.right + pad
  const cardY = y >= a.top - pad && y <= (row ? row.top : a.bottom + pad)
  const popupX = x >= b.left - pad && x <= b.right + pad
  const popupY = y >= b.top - pad && y <= b.bottom + pad
  // Bridge the shared span of separated edges, leaving the outer corners clear.
  return (cardX && cardY) || (popupX && popupY)
    || (cardX && popupX && y >= b.bottom && y <= a.top)
    || (cardY && popupY && x >= a.right && x <= b.left)
}

function selecting(popup: HTMLElement) {
  const selection = window.getSelection()
  return selection && !selection.isCollapsed && popup.contains(selection.anchorNode)
}

type Props = {
  frame: RefObject<HTMLDivElement | null>
  events: ReadonlyMap<string, Progress>
}

export function CanvasPreview({ frame, events }: Props) {
  const id = useId()
  const popup = useRef<HTMLDivElement>(null)
  const point = useRef<Point>({ x: 0, y: 0 })
  const [source, setSource] = useState<Source>()
  const event = source && events.get(source.id)
  const current = useEffectEvent(() => ({ source, events }))

  useLayoutEffect(() => {
    if (!source) return
    const canvas = frame.current, panel = popup.current
    const { card } = source
    if (!canvas || !panel || !canvas.contains(card)) {
      setSource(undefined)
      return
    }
    card.setAttribute('aria-describedby', id)
    position(canvas.getBoundingClientRect(), panel, point.current)
    const observer = new ResizeObserver(() => {
      if (!card.isConnected || !card.getClientRects().length) setSource(undefined)
      else position(canvas.getBoundingClientRect(), panel, point.current)
    })
    observer.observe(canvas)
    observer.observe(panel)
    observer.observe(card)
    return () => {
      observer.disconnect()
      card.removeAttribute('aria-describedby')
    }
  }, [source, event, frame, id])

  useEffect(() => {
    const canvas = frame.current!
    let hiddenOn: HTMLElement | undefined
    let pressed = false

    function move(e: PointerEvent) {
      if (e.pointerType === 'touch' || pressed || e.buttons || !(e.target instanceof Element)) return
      if (!canvas.contains(e.target)) {
        leave(e)
        return
      }
      const { source, events } = current()
      const panel = popup.current
      // Releasing capture dispatches pointerover before the user's next move.
      if (panel && e.type === 'pointerover' && selecting(panel)) return
      const at = { x: e.clientX, y: e.clientY }
      const card = e.target.closest<HTMLElement>('.task.completed')
      if (card !== hiddenOn) hiddenOn = undefined
      if (e.target.closest('.subagent-row')) {
        if (source) setSource(undefined)
        return
      }
      // A single move can cross the gap and land on the preview while the
      // browser is still targeting a different card behind its transparent layer.
      if (source && panel && card !== source.card && inside(panel.getBoundingClientRect(), at)) {
        if (source.tracking) setSource({ ...source, tracking: false })
        return
      }
      if (card && card !== hiddenOn && !e.target.closest('.react-flow__handle')) {
        const id = card.closest<HTMLElement>('.react-flow__node')?.dataset.id
        const row = strip(card)
        if (id && (!row || at.y < row.top) && nodeResultPreviewText(events.get(id))) {
          if (source?.card === card && panel && !source.tracking && coversPath(card, panel.getBoundingClientRect())) return
          const rect = canvas.getBoundingClientRect()
          const tracking = !atClippedEdge(rect, card, panel, at)
          point.current = at
          // Mount before a rapid exit or click, then move the layer without rendering again.
          if (source?.card === card && source.tracking === tracking && panel) position(rect, panel, at)
          else flushSync(() => setSource({ card, id, tracking }))
          return
        }
      }
      if (!source || !panel) return
      if (!nearby(source.card, panel.getBoundingClientRect(), at, canvas.clientWidth < 661 ? 11 : 13)) {
        setSource(undefined)
      } else if (source.tracking) setSource({ ...source, tracking: false })
    }

    function leave(e: PointerEvent) {
      hiddenOn = undefined
      if (e.pointerType !== 'touch' && !pressed && popup.current
        && (e.type === 'pointermove' || !selecting(popup.current))) setSource(undefined)
    }
    function dismiss() {
      hiddenOn = current().source?.card
      pressed = false
      setSource(undefined)
    }
    function down(e: PointerEvent) {
      if (e.target instanceof Element && popup.current?.contains(e.target)) {
        pressed = true
        // Keep Chromium's native selection inside the excerpt even during a
        // drag across another selectable activity log or out of the canvas.
        if (e.target.matches('.canvas-preview-excerpt')) e.target.setPointerCapture(e.pointerId)
        return
      }
      if (popup.current) dismiss()
    }
    function up(e: PointerEvent) {
      if (!pressed) return
      pressed = false
      // Releasing a drag outside the bubble must leave the selection available for copy.
      if (popup.current && !selecting(popup.current)) move(e)
    }
    function key(e: KeyboardEvent) {
      if (e.key !== 'Escape' || !popup.current) return
      e.preventDefault()
      dismiss()
    }
    function activate(e: MouseEvent) {
      if (e.detail === 0 && popup.current && e.target instanceof Element && e.target.closest('.react-flow__node')) dismiss()
    }
    const controller = new AbortController()
    const { signal } = controller
    canvas.addEventListener('pointerover', move, { capture: true, signal })
    document.addEventListener('pointermove', move, { capture: true, signal })
    canvas.addEventListener('pointerleave', leave, { signal })
    canvas.addEventListener('click', activate, { capture: true, signal })
    document.addEventListener('pointerdown', down, { capture: true, signal })
    document.addEventListener('pointerup', up, { capture: true, signal })
    document.addEventListener('pointercancel', up, { capture: true, signal })
    document.addEventListener('keydown', key, { capture: true, signal })
    window.addEventListener('blur', dismiss, { signal })
    return () => controller.abort()
  }, [frame])

  if (!source || !event) return null
  return <CompletedOutput key={source.id} ref={popup} id={id} event={event} tracking={source.tracking}
    onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
    onKeyDown={e => {
      e.stopPropagation()
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        window.getSelection()?.selectAllChildren(e.target as Node)
      }
      if ((e.ctrlKey || e.metaKey) && ['z', 'y'].includes(e.key.toLowerCase())) e.preventDefault()
    }} />
}
