import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { CompletedOutput } from './completed-output'
import { nodeResultPreviewText } from './node-result-preview'
import type { Progress } from './shared'
import type { SubagentActivity } from './subagent-activity'
import { SubagentPreview } from './subagent-preview'

type Source = { target: HTMLElement; id: string; centered?: boolean } & (
  | { kind: 'output'; tracking: boolean }
  | { kind: 'robot'; key: string; list: HTMLElement | null }
)
type Point = { x: number; y: number }
const outputMargin = 14

function previewBounds(canvas: HTMLElement, source: Source) {
  const rect = canvas.getBoundingClientRect()
  // List previews share the canvas origin but can extend over the inspector.
  if (source.kind === 'robot' && source.list) rect.width = canvas.parentElement!.getBoundingClientRect().right - rect.left
  return rect
}

function position(rect: DOMRect, popup: HTMLElement, source: Source, { x, y }: Point) {
  const width = popup.offsetWidth, height = popup.offsetHeight
  const margin = source.kind === 'robot' ? 9 : outputMargin
  let left = x - rect.left + (source.kind === 'robot' || rect.width < 661 ? -width / 2 : 12)
  let top = y - rect.top - height - 10
  if (source.kind === 'robot') {
    // Choose a side from the robot's center so moving within the tile won't flip the tip.
    const robot = source.target.getBoundingClientRect()
    if (source.list) {
      const middle = robot.left + robot.width / 2
      if (rect.right - middle >= width + 24) left = x - rect.left + 18
      else if (middle - rect.left >= width + 24) left = x - rect.left - width - 18
    }
    const center = robot.top + robot.height / 2 - rect.top
    const above = center > height + 28 || (rect.height - center < height + 28 && center > rect.height / 2)
    top = y - rect.top + (above ? -height - 18 : 18)
  }
  const clamp = (value: number, limit: number) => Math.max(margin, Math.min(value, limit - margin))
  popup.style.transform = `translate3d(${clamp(left, rect.width - width)}px, ${clamp(top, rect.height - height)}px, 0)`
}

function strip(card: HTMLElement) {
  return card.parentElement?.querySelector('.subagent-row')?.getBoundingClientRect()
}

function trigger(source: Source) {
  // The focusable node wraps both the card and its separate robot controls.
  return source.kind === 'output' && source.centered ? source.target.parentElement! : source.target
}

function inside(rect: DOMRect, { x, y }: Point) {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
}

function center(source: Source, canvas: DOMRect) {
  const box = source.target.getBoundingClientRect()
  if (source.kind === 'robot') {
    const point = { x: box.left + box.width / 2, y: box.top + box.height / 2 }
    return inside(canvas, point) ? point : undefined
  }
  // A panned card can still receive a tap or focus with its center offscreen.
  const left = Math.max(box.left, canvas.left), right = Math.min(box.right, canvas.right)
  const top = Math.max(box.top, canvas.top)
  const bottom = Math.min(strip(source.target)?.top ?? box.bottom, canvas.bottom)
  if (left < right && top < bottom) return { x: (left + right) / 2, y: (top + bottom) / 2 }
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
  const bottom = canvas.top + outputMargin + (popup?.offsetHeight ?? 0)
  if (x >= canvas.left + outputMargin && x <= canvas.right - outputMargin && y >= bottom) return false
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
  subagents?: ReadonlyMap<string, readonly SubagentActivity[]>
}

export function CanvasPreview({ frame, events, subagents }: Props) {
  const id = useId()
  const popup = useRef<HTMLDivElement>(null)
  const point = useRef<Point>({ x: 0, y: 0 })
  const [source, setSource] = useState<Source>()
  const event = source?.kind === 'output' && events.get(source.id)
  const agent = source?.kind === 'robot' && subagents?.get(source.id)?.find(item => item.key === source.key)
  const current = useEffectEvent(() => ({ source, events }))

  useLayoutEffect(() => {
    if (!source) return
    const canvas = frame.current, panel = popup.current
    const { target } = source
    if (!canvas || !panel || !canvas.parentElement?.contains(target)) {
      setSource(undefined)
      return
    }
    const control = trigger(source)
    const description = control.getAttribute('aria-describedby')
    control.setAttribute('aria-describedby', description ? description + ' ' + id : id)
    const refresh = () => {
      if (!target.isConnected || !target.getClientRects().length) return setSource(undefined)
      const rect = previewBounds(canvas, source)
      if (source.centered) {
        const at = center(source, rect)
        if (!at) return setSource(undefined)
        point.current = at
      }
      position(rect, panel, source, point.current)
    }
    refresh()
    const observer = new ResizeObserver(refresh)
    observer.observe(canvas)
    observer.observe(panel)
    observer.observe(target)
    const list = source.kind === 'robot' ? source.list : null
    // Focusing an offscreen row can queue a scroll before its preview opens.
    const scrollTop = list?.scrollTop
    const hide = () => { if (list?.scrollTop !== scrollTop) setSource(undefined) }
    list?.addEventListener('scroll', hide)
    // Siblings and viewport transforms can move a focused control without resizing it.
    const movement = source.centered && !list ? new MutationObserver(refresh) : undefined
    if (movement) {
      for (let parent = target.parentElement; parent && parent !== canvas; parent = parent.parentElement) {
        if (parent.matches('.react-flow__node')) observer.observe(parent)
        movement.observe(parent, { childList: parent === target.parentElement, attributeFilter: ['style', 'class'] })
      }
    }
    return () => {
      list?.removeEventListener('scroll', hide)
      observer.disconnect()
      movement?.disconnect()
      if (description) control.setAttribute('aria-describedby', description)
      else control.removeAttribute('aria-describedby')
    }
  }, [source, event, !!agent, frame, id])

  useEffect(() => {
    const canvas = frame.current!
    const editor = canvas.parentElement!
    let hiddenOn: HTMLElement | undefined
    let touched: HTMLElement | undefined
    let pressed = false

    function showRobot(target: HTMLElement, at?: Point) {
      const { source } = current()
      if (at) point.current = at
      if (at && source?.kind === 'robot' && !source.centered && source.target === target && popup.current) {
        position(previewBounds(canvas, source), popup.current, source, at)
        return
      }
      const id = target.dataset.nodeId ?? target.closest<HTMLElement>('.react-flow__node')?.dataset.id
      const key = target.dataset.subagentKey
      const list = target.closest<HTMLElement>('.subagent-list')
      if (id && key) flushSync(() => setSource({ kind: 'robot', target, id, key, centered: !at, list }))
    }

    function centerOutput(target: HTMLElement, toggle = false) {
      const id = target.parentElement?.dataset.id
      if (!id || !nodeResultPreviewText(current().events.get(id))) return false
      hiddenOn = undefined
      if (!toggle || target !== touched) {
        flushSync(() => setSource({ kind: 'output', target, id, centered: true, tracking: false }))
      }
      return true
    }

    function move(e: PointerEvent) {
      if (e.pointerType === 'touch' || pressed || e.buttons || !(e.target instanceof Element)) return
      const robots = e.target.closest('.subagent-row, .subagent-list')
      if (!editor.contains(e.target) || (!robots && !canvas.contains(e.target))) {
        leave(e)
        return
      }
      const { source, events } = current()
      const output = source?.kind === 'output' ? source : undefined
      const panel = output ? popup.current : null
      // Releasing capture dispatches pointerover before the user's next move.
      if (panel && e.type === 'pointerover' && selecting(panel)) return
      const at = { x: e.clientX, y: e.clientY }
      // The whole strip takes precedence, including branches, gaps and overflow.
      if (robots) {
        const robot = e.target.closest<HTMLElement>('[data-subagent-key]')
        if (robot !== hiddenOn) hiddenOn = undefined
        if (robot && robot !== hiddenOn) showRobot(robot, at)
        else if (source) setSource(undefined)
        return
      }
      const card = e.target.closest<HTMLElement>('.task.completed')
      if (card !== hiddenOn) hiddenOn = undefined
      // A single move can cross the gap and land on the preview while the
      // browser is still targeting a different card behind its transparent layer.
      if (output && panel && card !== output.target && inside(panel.getBoundingClientRect(), at)) {
        const row = strip(output.target)
        if (row && inside(row, at)) setSource(undefined)
        else if (output.tracking) setSource({ ...output, tracking: false })
        return
      }
      if (card && card !== hiddenOn && !e.target.closest('.react-flow__handle')) {
        const id = card.closest<HTMLElement>('.react-flow__node')?.dataset.id
        const row = strip(card)
        if (id && (!row || at.y < row.top) && nodeResultPreviewText(events.get(id))) {
          if (output?.target === card && panel && !output.tracking && coversPath(card, panel.getBoundingClientRect())) return
          const rect = canvas.getBoundingClientRect()
          const tracking = !atClippedEdge(rect, card, panel, at)
          point.current = at
          // Mount before a rapid exit or click, then move the layer without rendering again.
          if (output?.target === card && output.tracking === tracking && panel) position(rect, panel, output, at)
          else flushSync(() => setSource({ kind: 'output', target: card, id, tracking }))
          return
        }
      }
      if (!output || !panel) return
      if (!nearby(output.target, panel.getBoundingClientRect(), at, canvas.clientWidth < 661 ? 11 : 13)) {
        setSource(undefined)
      } else if (output.tracking) setSource({ ...output, tracking: false })
    }

    function leaveRobot(e: PointerEvent) {
      if (e.pointerType === 'touch') return
      const { source } = current()
      if (source?.kind === 'robot' && e.target === source.target) setSource(undefined)
      if (e.target === hiddenOn) hiddenOn = undefined
    }
    function focus(e: FocusEvent) {
      const target = e.target
      if (pressed || !(target instanceof HTMLElement) || !target.matches(':focus-visible')) return
      if (target.matches('[data-subagent-key]') && current().source?.target !== target) {
        hiddenOn = undefined
        showRobot(target)
      } else if (target.matches('.react-flow__node')) {
        const card = target.querySelector<HTMLElement>(':scope > .task.completed')
        if (card) centerOutput(card)
      }
    }
    function blur(e: FocusEvent) {
      const { source } = current()
      if (source?.centered && e.target === trigger(source)
        && !(e.relatedTarget instanceof Node && popup.current?.contains(e.relatedTarget))) setSource(undefined)
    }
    function leave(e: PointerEvent) {
      hiddenOn = undefined
      if (e.pointerType !== 'touch' && !pressed && popup.current
        && (e.type === 'pointermove' || !selecting(popup.current))) setSource(undefined)
    }
    function dismiss() {
      // A click elsewhere can arrive before React has committed the pointer leave.
      const { source } = current()
      hiddenOn = source?.kind === 'robot' && !source.target.matches(':hover') ? undefined : source?.target
      pressed = false
      setSource(undefined)
    }
    function down(e: PointerEvent) {
      // Touch clicks arrive after pointerdown dismisses a preview. Remember
      // the previous card so a second tap closes it, and a drag never opens it.
      touched = e.pointerType === 'touch' ? current().source?.target : undefined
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
      if (!(e.target instanceof Element)) return
      if (e.detail === 0 && popup.current && e.target.closest('.react-flow__node, .subagent-list')) dismiss()
      if (!(e instanceof PointerEvent) || e.pointerType !== 'touch'
        || e.target.closest('.react-flow__handle, .task-activity, .task-questions, button, a')) return
      const card = e.target.closest<HTMLElement>('.task.completed')
      if (card && centerOutput(card, true)) e.stopPropagation()
    }
    const controller = new AbortController()
    const { signal } = controller
    // Scrolling the inspector fires pointerover under a stationary pointer.
    // Only actual pointer movement should start a new list preview.
    canvas.addEventListener('pointerover', move, { capture: true, signal })
    editor.addEventListener('pointerleave', leaveRobot, { capture: true, signal })
    editor.addEventListener('focusin', focus, { signal })
    editor.addEventListener('focusout', blur, { signal })
    document.addEventListener('pointermove', move, { capture: true, signal })
    canvas.addEventListener('pointerleave', leave, { signal })
    editor.addEventListener('click', activate, { capture: true, signal })
    document.addEventListener('pointerdown', down, { capture: true, signal })
    document.addEventListener('pointerup', up, { capture: true, signal })
    document.addEventListener('pointercancel', up, { capture: true, signal })
    document.addEventListener('keydown', key, { capture: true, signal })
    window.addEventListener('blur', dismiss, { signal })
    return () => controller.abort()
  }, [frame])

  if (agent) return <SubagentPreview key={agent.key} ref={popup} id={id} agent={agent} />
  if (!event || source?.kind !== 'output') return null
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
