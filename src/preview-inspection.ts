import type { PreviewPoint, PreviewRect, PreviewTarget } from './result-evidence'

export type PreviewQuery =
  | { kind: 'element'; point: PreviewPoint }
  | { kind: 'region'; rect: PreviewRect }
  | { kind: 'watch'; target: PreviewTarget }
  | { kind: 'scroll'; delta: PreviewPoint }

// Runs entirely in the preview frame. Keep this function self-contained so
// Electron can install it without a preload or any desktop capabilities.
export function installPreviewInspection() {
  function selectorFor(element: Element) {
    const parts = []
    for (let node: Element | null = element; node; node = node.parentElement) {
      if (node.id) {
        const id = '#' + CSS.escape(node.id)
        if (document.querySelectorAll(id).length === 1) {
          parts.unshift(id)
          break
        }
      }
      const name = node.localName
      const peers = node.parentElement && Array.from(node.parentElement.children).filter(child => child.localName === name)
      const index = peers && peers.length > 1 ? `:nth-of-type(${peers.indexOf(node) + 1})` : ''
      parts.unshift(CSS.escape(name) + index)
    }
    return parts.join(' > ')
  }

  function clip(left: number, top: number, right: number, bottom: number): PreviewRect | undefined {
    const x = Math.max(0, left)
    const y = Math.max(0, top)
    const width = Math.min(1, right) - x
    const height = Math.min(1, bottom) - y
    if (width > 0 && height > 0) return { x, y, width, height }
  }

  function measure(element: Element) {
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return
    const box = element.getBoundingClientRect()
    return clip(box.left / innerWidth, box.top / innerHeight, box.right / innerWidth, box.bottom / innerHeight)
  }

  function locate(target: PreviewTarget, reveal: boolean) {
    if (target.kind === 'region') {
      const { rect, scroll } = target
      const x = rect.x + ((scroll?.x ?? 0) - scrollX) / innerWidth
      const y = rect.y + ((scroll?.y ?? 0) - scrollY) / innerHeight
      return clip(x, y, x + rect.width, y + rect.height)
    }
    // A responsive layout can move a saved element. Never use the old
    // coordinates for a missing or ambiguous selector.
    const matches = document.querySelectorAll(target.selector)
    if (matches.length !== 1) return
    if (reveal && !measure(matches[0])) {
      matches[0].scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    }
    return measure(matches[0])
  }

  function geometry(rect: PreviewRect) {
    const viewport = { width: innerWidth, height: innerHeight }
    return scrollX || scrollY ? { viewport, rect, scroll: { x: scrollX, y: scrollY } } : { viewport, rect }
  }

  function watch(target: PreviewTarget, reply: MessagePort) {
    window.scrollTo({ left: target.scroll?.x ?? 0, top: target.scroll?.y ?? 0, behavior: 'instant' })
    let previous: string | undefined
    let frame: number
    function refresh() {
      const rect = locate(target, previous === undefined)
      const key = JSON.stringify([rect, scrollX, scrollY, innerWidth, innerHeight])
      if (key !== previous) {
        const identity = target.kind === 'element' ? { kind: 'element', selector: target.selector } : { kind: 'region' }
        reply.postMessage(rect && { ...identity, ...geometry(rect) })
        previous = key
      }
      frame = requestAnimationFrame(refresh)
    }
    reply.onmessage = () => {
      cancelAnimationFrame(frame)
      reply.close()
    }
    refresh()
  }

  const channel = new MessageChannel()
  channel.port1.onmessage = ({ data, ports }: MessageEvent<PreviewQuery>) => {
    if (data.kind === 'scroll') {
      window.scrollBy({ left: data.delta.x, top: data.delta.y, behavior: 'instant' })
      return
    }
    const [reply] = ports
    try {
      if (data.kind === 'watch') return watch(data.target, reply)
      if (data.kind === 'region') {
        reply.postMessage({ kind: 'region', ...geometry(data.rect) })
      } else {
        const element = document.elementFromPoint(data.point.x * innerWidth, data.point.y * innerHeight)
        const rect = element && measure(element)
        reply.postMessage(element && rect && { kind: 'element', selector: selectorFor(element), ...geometry(rect) })
      }
    } catch {
      // A saved CSS selector can be invalid, or the page can change mid-query.
      reply.postMessage(undefined)
    }
    reply.close()
  }
  parent.postMessage('graphit-preview-inspection', '*', [channel.port2])
}
