import { randomUUID } from 'node:crypto'
import { extname, sep } from 'node:path'
import { openResultPreview, readPreviewAsset, type PreviewContent } from './result-source'

export type BrowserPreview = PreviewContent & { url: string }
export const previewScheme = 'graphit-preview'

// Let Chromium discover dependencies, including imports in CSS and modules.
// An extension alone never authorizes a fetch, XHR, frame or worker.
const assets: Record<string, [string, string]> = {
  '.css': ['stylesheet', 'text/css'],
  '.js': ['script', 'text/javascript'], '.mjs': ['script', 'text/javascript'],
  '.png': ['image', 'image/png'], '.jpg': ['image', 'image/jpeg'], '.jpeg': ['image', 'image/jpeg'],
  '.gif': ['image', 'image/gif'], '.webp': ['image', 'image/webp'], '.svg': ['image', 'image/svg+xml'],
  '.ico': ['image', 'image/x-icon'], '.avif': ['image', 'image/avif'], '.bmp': ['image', 'image/bmp'],
  '.woff': ['font', 'font/woff'], '.woff2': ['font', 'font/woff2'],
  '.ttf': ['font', 'font/ttf'], '.otf': ['font', 'font/otf'],
  '.mp4': ['media', 'video/mp4'], '.webm': ['media', 'video/webm'],
  '.mp3': ['media', 'audio/mpeg'], '.ogg': ['media', 'audio/ogg'], '.wav': ['media', 'audio/wav'],
}

const common = "default-src 'none'; base-uri 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:;"
const policy = {
  thumbnail: common + " form-action 'none'; sandbox allow-same-origin",
  live: common + " form-action 'self'; worker-src 'none'; script-src 'self' 'unsafe-inline';" +
    " media-src 'self' data: blob:; connect-src data: blob:; sandbox allow-scripts allow-same-origin allow-forms",
}

type Page = { mode: keyof typeof policy; path: string; html: string; file?: { folder: string; path: string } }
type BrowserRequest = Pick<Electron.OnBeforeRequestListenerDetails, 'url' | 'resourceType' | 'initiatorOrigin'>

// Every open gets a separate origin, including two opens of the same document.
// The host is an opaque handle. No URL contains the absolute filesystem root.
export class BrowserPreviews {
  private pages = new Map<string, Page>()

  constructor(private clearStorage: (origin: string) => void) {}

  async open(folder: string, source: unknown, { html, mode = 'live' }: { html?: unknown; mode?: Page['mode'] } = {}) {
    const pages = this.pages
    function register(page: Page) {
      const host = randomUUID()
      pages.set(host, page)
      return `${previewScheme}://${host}${page.path}`
    }
    if (html === undefined) return openResultPreview(folder, source, (path, html) => {
      if (pages !== this.pages) throw new Error()
      return register({ mode, html, path: '/' + path.split(sep).map(encodeURIComponent).join('/'), file: { folder, path } })
    })
    if (typeof html !== 'string' || !html.trim()) throw new Error('Could not load this preview.')
    return { kind: 'html', html, url: register({ mode, html, path: '/index.html' }) } as const
  }

  close(url: unknown) {
    if (typeof url !== 'string') return
    const host = this.lookup(url)?.url.host
    if (host && this.pages.delete(host)) this.clearStorage(`${previewScheme}://${host}`)
  }

  clear() {
    for (const host of this.pages.keys()) this.clearStorage(`${previewScheme}://${host}`)
    this.pages = new Map()
  }

  private lookup(address: string) {
    const url = URL.parse(address)
    if (!url || url.protocol !== previewScheme + ':' || url.username || url.password || url.port) return
    const page = this.pages.get(url.host)
    if (!page) return
    if (url.pathname === page.path) return { url, page, type: 'subFrame', mime: 'text/html; charset=utf-8' }
    if (!page.file || /[\\:]|%(?:2f|5c|3a)/i.test(url.pathname)) return
    const asset = assets[extname(url.pathname).toLowerCase()]
    if (page.mode === 'thumbnail' && !['stylesheet', 'image', 'font'].includes(asset?.[0])) return
    if (asset) return { url, page, type: asset[0], mime: asset[1] }
  }

  isDocument(url: string) {
    return this.lookup(url)?.type === 'subFrame'
  }

  canInspect(origin: string) {
    const url = URL.parse(origin)
    return url?.protocol === previewScheme + ':' && this.pages.get(url.host)?.mode === 'live'
  }

  allows({ url, resourceType, initiatorOrigin }: BrowserRequest) {
    if (url.startsWith('data:') || url.startsWith('blob:')) return true
    if (!url.startsWith(previewScheme + ':')) return !initiatorOrigin?.startsWith(previewScheme + ':')
    const target = this.lookup(url)
    if (target?.type !== resourceType) return false
    const origin = `${previewScheme}://${target.url.host}`
    if (resourceType === 'subFrame' && !initiatorOrigin?.startsWith(previewScheme + ':')) return true
    return initiatorOrigin === origin && (resourceType !== 'subFrame' || target.page.mode === 'live')
  }

  async respond(request: Request) {
    const target = this.lookup(request.url)
    if (request.method !== 'GET' || !target) return Response.error()
    const { page, url, type, mime } = target
    const headers = {
      'Content-Type': mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': policy[page.mode], 'Referrer-Policy': 'no-referrer', 'X-DNS-Prefetch-Control': 'off',
    }
    if (type === 'subFrame') return new Response(page.html, { headers })
    if (!page.file) return Response.error()
    try {
      const bytes = await readPreviewAsset(page.file.folder, page.file.path, url.pathname.slice(1))
      if (this.pages.get(url.host) === page) return new Response(bytes, { headers })
    } catch {
      // Never send native paths, access errors or file metadata to the document.
    }
    return Response.error()
  }
}
