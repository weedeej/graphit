import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import type { BrowserPreview } from './browser-preview'
import type { PreviewQuery } from './preview-inspection'
import { validPreviewTarget, type PreviewPoint, type PreviewRect, type PreviewSize, type PreviewTarget } from './result-evidence'
import './preview-surface.css'

type Hit = Promise<PreviewTarget | undefined>
type Press = { pointerId: number; point: PreviewPoint; element?: Hit }
type Props = {
  content: BrowserPreview
  mode: 'view' | PreviewTarget['kind']
  zoom: number
  target?: PreviewTarget
  mark?: PreviewMark
  onMark: (mark?: PreviewMark) => void
  onElementPress: (target: Hit, pointerId: number) => void
  onSelect: (target: PreviewTarget) => void
}
export type PreviewMark = { target: PreviewTarget; visible: PreviewTarget }

// A reply port belongs to one hit test or one visible annotation. Treat the
// frame as untrusted even after checking its window and unique origin.
function inspect(port: MessagePort, query: Exclude<PreviewQuery, { kind: 'scroll' }>, viewport: PreviewSize,
  receive: (result?: PreviewTarget) => void) {
  const { port1, port2 } = new MessageChannel()
  const expected = query.kind === 'watch' ? query.target : query
  port1.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (query.kind !== 'watch') port1.close()
    const valid = validPreviewTarget(data) && data.kind === expected.kind &&
      data.viewport.width === viewport.width && data.viewport.height === viewport.height &&
      (!('selector' in expected) || (data.kind === 'element' && data.selector === expected.selector))
    receive(valid ? data : undefined)
  }
  port.postMessage(query, [port2])
  return () => {
    if (query.kind === 'watch') port1.postMessage('stop')
    port1.close()
  }
}

function fraction(value: number) {
  return Math.max(0, Math.min(1, value))
}

function position(event: MouseEvent<HTMLDivElement>): PreviewPoint {
  const box = event.currentTarget.getBoundingClientRect()
  return { x: fraction((event.clientX - box.left) / box.width), y: fraction((event.clientY - box.top) / box.height) }
}

function rectangle(a: PreviewPoint, b: PreviewPoint): PreviewRect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) }
}

function fitScale(content: BrowserPreview, space: PreviewSize, viewport: PreviewSize) {
  // Keep long HTML documents readable at full width. Images should fit on both axes.
  const widthScale = space.width / viewport.width
  return content.kind === 'image' ? Math.min(widthScale, space.height / viewport.height) : widthScale
}

export function PreviewSurface({ content, mode, zoom, target, mark, onMark, onElementPress, onSelect }: Props) {
  const surface = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const selection = useRef<HTMLDivElement>(null)
  const start = useRef<Press | undefined>(undefined)
  const gesture = useRef(0)
  const hover = useRef<(() => void) | undefined>(undefined)
  const [inspector, setInspector] = useState<MessagePort>()
  const [outline, setOutline] = useState<PreviewRect>()
  const [space, setSpace] = useState<PreviewSize>()
  const [layout, setLayout] = useState(target?.viewport)
  const viewport = target?.viewport ?? layout ?? space
  const [ready, setReady] = useState(content.kind === 'html')
  const [failed, setFailed] = useState(false)

  useLayoutEffect(() => {
    if (content.kind !== 'html') return
    const origin = 'graphit-preview://' + new URL(content.url).host
    let current: MessagePort | undefined
    function connect(event: MessageEvent) {
      if (!frame.current || event.source !== frame.current.contentWindow || event.origin !== origin ||
        event.data !== 'graphit-preview-inspection' || event.ports.length !== 1) return
      current?.close()
      current = event.ports[0]
      setInspector(current)
    }
    window.addEventListener('message', connect)
    return () => {
      window.removeEventListener('message', connect)
      current?.close()
    }
  }, [content])

  // Keep the source layout fixed. Only its display scale changes when the
  // container resizes, including when the feedback editor opens below it.
  useLayoutEffect(() => {
    const panel = surface.current!
    const observer = new ResizeObserver(() => {
      const size = { width: panel.clientWidth, height: panel.clientHeight }
      if (!size.width || !size.height) return
      setSpace(size)
      if (content.kind === 'html') setLayout(current => current ?? size)
    })
    observer.observe(panel)
    return () => observer.disconnect()
  }, [content.kind])
  useLayoutEffect(() => {
    if (target) setLayout(target.viewport)
    start.current = undefined
    setOutline(undefined)
    return () => {
      gesture.current++
      hover.current?.()
    }
  }, [mode, target, inspector])
  useLayoutEffect(() => {
    onMark(undefined)
    if (!ready || !target) return
    if (content.kind === 'image') onMark({ target, visible: target })
    else if (inspector) {
      return inspect(inspector, { kind: 'watch', target }, target.viewport, visible => {
        onMark(visible && { target, visible })
      })
    }
  }, [ready, target, inspector, content.kind, onMark])
  useLayoutEffect(() => {
    if (mark) selection.current?.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' } as ScrollIntoViewOptions)
  }, [mark?.target, space, zoom])

  function pick(query: Extract<PreviewQuery, { kind: 'element' | 'region' }>): Hit {
    const id = gesture.current
    return new Promise(resolve => {
      if (!inspector || !viewport) return resolve(undefined)
      inspect(inspector, query, viewport, result => resolve(gesture.current === id ? result : undefined))
    })
  }

  function cancelPress({ pointerId }: { pointerId: number }) {
    if (start.current?.pointerId !== pointerId) return
    start.current = undefined
    setOutline(undefined)
  }

  function clearHover() {
    hover.current?.()
    if (!start.current) setOutline(undefined)
  }

  const scale = space && viewport ? fitScale(content, space, viewport) * zoom : 1
  const rect = target ? (mark?.target === target && mark.visible.rect) : outline
  return (
    <div className="preview-surface" role="region" aria-label="UI preview" ref={surface} tabIndex={0}
      onScroll={clearHover}>
      {failed ? <div role="alert">Could not display this preview.</div> : viewport && (
        <div className="preview-page" data-mode={mode}
          style={{ width: viewport.width * scale, height: viewport.height * scale, visibility: ready ? 'visible' : 'hidden' }}
          onWheel={event => {
            if (mode === 'view' || !inspector || start.current) return
            clearHover()
            inspector.postMessage({ kind: 'scroll', delta: { x: event.deltaX / scale, y: event.deltaY / scale } })
          }}
          onPointerDown={event => {
            if (mode === 'view' || !event.isPrimary || event.button !== 0 || start.current) return
            gesture.current++
            hover.current?.()
            const { pointerId } = event
            const point = position(event)
            const element = mode === 'element' ? pick({ kind: 'element', point }) : undefined
            start.current = { point, pointerId, element }
            event.currentTarget.setPointerCapture(pointerId)
            if (element) {
              onElementPress(element, pointerId)
              void element.then(hit => { if (start.current?.element === element) setOutline(hit?.rect) })
            }
          }}
          onPointerMove={event => {
            const press = start.current
            if (press) {
              if (!press.element && press.pointerId === event.pointerId) setOutline(rectangle(press.point, position(event)))
              return
            }
            if (mode === 'element' && inspector) {
              hover.current?.()
              hover.current = inspect(inspector, { kind: 'element', point: position(event) }, viewport, hit => setOutline(hit?.rect))
            }
          }}
          onPointerUp={async event => {
            const press = start.current
            if (press?.pointerId !== event.pointerId) return
            cancelPress(event)
            if (press.element) {
              // Only a release on the original element opens the feedback editor.
              // The dialog handles drops over its own Steer button.
              if (!event.currentTarget.contains(document.elementFromPoint(event.clientX, event.clientY))) return
              const [from, to] = await Promise.all([press.element, pick({ kind: 'element', point: position(event) })])
              if (from?.kind === 'element' && to?.kind === 'element' && from.selector === to.selector) onSelect(from)
              return
            }
            const rect = rectangle(press.point, position(event))
            if (!rect.width || !rect.height) return
            if (content.kind === 'image') return onSelect({ kind: 'region', rect, viewport })
            const hit = await pick({ kind: 'region', rect })
            if (hit) onSelect(hit)
          }}
          onPointerLeave={clearHover}
          onLostPointerCapture={cancelPress} onPointerCancel={cancelPress}>
          {content.kind === 'html' ? (
            <iframe ref={frame} title="Preview document" sandbox="allow-scripts allow-forms allow-same-origin"
              referrerPolicy="no-referrer" src={content.url} inert={mode !== 'view'}
              style={{ ...viewport, transform: `scale(${scale})` }} onError={() => setFailed(true)} />
          ) : (
            <img src={content.url} alt="Preview image" draggable={false} onError={() => setFailed(true)}
              onLoad={({ currentTarget: image }) => {
                setLayout(current => current ?? { width: image.naturalWidth, height: image.naturalHeight })
                setReady(true)
              }} />
          )}
          {rect && <div className="preview-selection" ref={selection} role={target ? 'img' : undefined}
            aria-label={target && 'Selected ' + target.kind} style={{
              left: rect.x * 100 + '%', top: rect.y * 100 + '%', width: rect.width * 100 + '%', height: rect.height * 100 + '%',
            }} />}
        </div>
      )}
    </div>
  )
}
