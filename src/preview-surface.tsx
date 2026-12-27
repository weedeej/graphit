import { useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent, type Ref } from 'react'
import type { PreviewRect, PreviewSize, PreviewTarget } from './result-evidence'
import type { PreviewContent } from './result-source'
import './preview-surface.css'

type Props = {
  content: PreviewContent
  mode: 'view' | PreviewTarget['kind']
  zoom: number
  target?: PreviewTarget
  mark?: PreviewMark
  onMark: (mark?: PreviewMark) => void
  onElementPress: (target: PreviewTarget, pointerId: number) => void
  onSelect: (target: PreviewTarget) => void
}
export type PreviewMark = { target: PreviewTarget; rect: PreviewRect }

// Install the frame policy before adopting any nodes. The frame needs same-origin
// access for hit testing, but cannot run script, submit forms or open windows.
const frameSource = `<!doctype html><meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">`

async function renderDocument(doc: Document, html: string) {
  // Electron's Sanitizer API preserves inline CSS with a custom configuration.
  // Adopt the detached, sanitized tree directly, without reparsing its markup.
  const parser = Document as typeof Document & {
    parseHTML(input: string, options: { sanitizer: {
      removeElements: (string | { name: string; namespace: string })[]
      removeAttributes: string[]
    } }): Document
  }
  const root = parser.parseHTML(html, { sanitizer: {
    removeElements: [
      'base', 'link', 'meta', 'iframe', 'frame', 'frameset', 'embed', 'object', 'template', 'audio', 'video',
      ...['animate', 'animateMotion', 'animateTransform', 'set'].map(name => ({ name, namespace: 'http://www.w3.org/2000/svg' })),
    ],
    removeAttributes: ['name', 'autofocus', 'accesskey', 'contenteditable', 'loading', 'href', 'action', 'formaction'],
  } }).documentElement
  const style = doc.createElement('style')
  style.textContent = `
    html { overflow: hidden !important }
    *, *::before, *::after { animation: none !important; transition: none !important }
  `
  root.querySelector('head')!.append(style)
  doc.replaceChild(root, doc.documentElement)
  await Promise.allSettled(Array.from(doc.images, image => image.decode()))
  return { width: root.scrollWidth, height: root.scrollHeight }
}

// Thumbnails use the same isolated document as the interactive surface,
// without its focus, scrolling or annotation controls.
export function PreviewMedia({ content, frame, frameStyle, onReady, onError }: {
  content: PreviewContent
  frame?: Ref<HTMLIFrameElement>
  frameStyle?: CSSProperties
  onReady: (size: PreviewSize) => void
  onError: () => void
}) {
  return content.kind === 'html' ? (
    <iframe ref={frame} inert tabIndex={-1} title="Preview document" sandbox="allow-same-origin"
      srcDoc={frameSource} style={frameStyle} onError={onError}
      onLoad={event => {
        const doc = event.currentTarget.contentDocument
        if (doc?.URL === 'about:srcdoc') renderDocument(doc, content.html).then(onReady, onError)
      }} />
  ) : (
    <img src={content.url} alt="Preview image" draggable={false} onError={onError}
      onLoad={({ currentTarget: image }) => onReady({ width: image.naturalWidth, height: image.naturalHeight })} />
  )
}

function selectorFor(element: Element) {
  const parts = []
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (node.id) {
      const id = '#' + CSS.escape(node.id)
      if (node.ownerDocument.querySelectorAll(id).length === 1) {
        parts.unshift(id)
        break
      }
    }
    // Stripping a preceding script must not change which button the selector
    // resolves to when a developer uses it in the original document.
    const name = node.localName
    const peers = node.parentElement && Array.from(node.parentElement.children).filter(child => child.localName === name)
    const index = peers && peers.length > 1 ? `:nth-of-type(${peers.indexOf(node) + 1})` : ''
    parts.unshift(CSS.escape(name) + index)
  }
  return parts.join(' > ')
}

type Point = { x: number; y: number }
type Press = { pointerId: number } & ({ point: Point } | { element: Element; target: PreviewTarget })

function fraction(value: number) {
  return Math.max(0, Math.min(1, value))
}

function position(event: MouseEvent<HTMLDivElement>): Point {
  const box = event.currentTarget.getBoundingClientRect()
  return { x: fraction((event.clientX - box.left) / box.width), y: fraction((event.clientY - box.top) / box.height) }
}

function rectangle(a: Point, b: Point): PreviewRect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) }
}

function elementRect(element: Element, viewport: PreviewSize) {
  const { width, height } = viewport
  if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return
  const box = element.getBoundingClientRect()
  const rect = rectangle(
    { x: fraction(box.left / width), y: fraction(box.top / height) },
    { x: fraction(box.right / width), y: fraction(box.bottom / height) },
  )
  if (rect.width && rect.height) return rect
}

function elementAt(doc: Document, point: Point, viewport: PreviewSize) {
  const element = doc.elementFromPoint(point.x * viewport.width, point.y * viewport.height)
  if (!element) return
  const rect = elementRect(element, viewport)
  if (rect) return { element, rect }
}

function locateTarget(doc: Document | null | undefined, target: PreviewTarget) {
  if (target.kind === 'region') return target.rect
  // A media preference can move an element without changing the source.
  // Never fall back to its old coordinates if its selector no longer resolves.
  try {
    const matches = doc?.querySelectorAll(target.selector)
    if (matches?.length === 1) return elementRect(matches[0], target.viewport)
  } catch {
    // Persisted selectors may be invalid CSS.
  }
}

function fitScale(content: PreviewContent, space: PreviewSize, viewport: PreviewSize) {
  // Keep long HTML documents readable at full width. Images should fit on both axes.
  const widthScale = space.width / viewport.width
  return content.kind === 'image' ? Math.min(widthScale, space.height / viewport.height) : widthScale
}

export function PreviewSurface({ content, mode, zoom, target, mark, onMark, onElementPress, onSelect }: Props) {
  const surface = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const selection = useRef<HTMLDivElement>(null)
  const start = useRef<Press | undefined>(undefined)
  const [outline, setOutline] = useState<PreviewRect>()
  const [space, setSpace] = useState<PreviewSize>()
  const [layout, setLayout] = useState(target?.viewport)
  const viewport = target?.viewport ?? layout ?? space
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)

  // Keep the source layout fixed. Only its display scale changes when the
  // container resizes, including when the feedback editor opens below it.
  useLayoutEffect(() => {
    const panel = surface.current!
    const observer = new ResizeObserver(() => {
      const size = { width: panel.clientWidth, height: panel.clientHeight }
      if (!size.width || !size.height) return
      setSpace(size)
    })
    observer.observe(panel)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (target) setLayout(target.viewport)
    start.current = undefined
    setOutline(undefined)
  }, [mode, target])
  useLayoutEffect(() => {
    const rect = ready && target && locateTarget(frame.current?.contentDocument, target)
    onMark(target && rect ? { target, rect } : undefined)
  }, [ready, target, space, zoom, onMark])
  useLayoutEffect(() => {
    if (mark) selection.current?.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' } as ScrollIntoViewOptions)
  }, [mark])

  function loaded(size: PreviewSize) {
    if (!size.width || !size.height) return setFailed(true)
    // A saved target may have been opened while inline images were decoding.
    setLayout(current => current ?? size)
    setReady(true)
  }

  function cancelPress({ pointerId }: { pointerId: number }) {
    if (start.current?.pointerId !== pointerId) return
    start.current = undefined
    setOutline(undefined)
  }

  const scale = space && viewport ? fitScale(content, space, viewport) * zoom : 1
  const rect = target ? (mark?.target === target && mark.rect) : outline
  return (
    <div className="preview-surface" role="region" aria-label="UI preview" ref={surface} tabIndex={0}
      onScroll={() => { if (mode === 'element' && !start.current) setOutline(undefined) }}>
      {failed ? <div role="alert">Could not display this preview.</div> : viewport && (
        <div className="preview-page" data-mode={mode}
          style={{ width: viewport.width * scale, height: viewport.height * scale, visibility: ready ? 'visible' : 'hidden' }}
          onPointerDown={event => {
            if (mode === 'view' || !event.isPrimary || event.button !== 0 || start.current) return
            const { pointerId } = event
            const point = position(event)
            if (mode === 'element') {
              const doc = frame.current?.contentDocument
              const hit = doc && elementAt(doc, point, viewport)
              if (!hit) return
              const target: PreviewTarget = { kind: 'element', selector: selectorFor(hit.element), rect: hit.rect, viewport }
              start.current = { pointerId, element: hit.element, target }
              setOutline(hit.rect)
              onElementPress(target, pointerId)
            } else start.current = { point, pointerId }
            event.currentTarget.setPointerCapture(pointerId)
          }}
          onPointerMove={event => {
            const press = start.current
            if (press) {
              if ('point' in press && press.pointerId === event.pointerId) setOutline(rectangle(press.point, position(event)))
              return
            }
            const doc = frame.current?.contentDocument
            if (mode === 'element' && doc) setOutline(elementAt(doc, position(event), viewport)?.rect)
          }}
          onPointerUp={event => {
            const press = start.current
            if (press?.pointerId !== event.pointerId) return
            cancelPress(event)
            if ('element' in press) {
              // A release over the toolbar is handled by the dialog. Only a
              // release on the original element is an annotation click.
              if (!event.currentTarget.contains(document.elementFromPoint(event.clientX, event.clientY))) return
              const hit = elementAt(press.element.ownerDocument, position(event), viewport)
              if (hit?.element === press.element) onSelect(press.target)
              return
            }
            const area = rectangle(press.point, position(event))
            if (area.width && area.height) onSelect({ kind: 'region', rect: area, viewport })
          }}
          onPointerLeave={() => { if (!start.current) setOutline(undefined) }}
          onLostPointerCapture={cancelPress} onPointerCancel={cancelPress}>
          <PreviewMedia content={content} frame={frame} frameStyle={{ ...viewport, transform: `scale(${scale})` }}
            onReady={loaded} onError={() => setFailed(true)} />
          {rect && <div className="preview-selection" ref={selection} role={target ? 'img' : undefined}
            aria-label={target && 'Selected ' + target.kind} style={{
              left: rect.x * 100 + '%', top: rect.y * 100 + '%', width: rect.width * 100 + '%', height: rect.height * 100 + '%',
            }} />}
        </div>
      )}
    </div>
  )
}
