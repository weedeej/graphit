import { constants as buffer } from 'node:buffer'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export type ResultSource = { path: string; text: string; line?: number }
export type PreviewContent = { kind: 'html'; html: string; url?: string } | { kind: 'image'; url: string }

export function inlinePreview(html: unknown) {
  if (typeof html !== 'string' || !html.trim()) throw new Error('Could not load this preview.')
  return { kind: 'html', html } as const
}

function projectPath(folder: string, reference: string) {
  // Markdown encodes spaces and Windows separators, and may prefix a drive with '/'.
  let file = decodeURIComponent(reference)
  if (sep === '\\') file = file.replace(/^\/(?=[a-z]:[\\/])/i, '')
  if (/^[\\/]{2}/.test(folder) || /^[\\/]{2}/.test(file)) return
  const local = sep === '\\' ? file.replace(/^[a-z]:[\\/](?![\\/])/i, '') : file
  if (!local || /[:*?"<>|\x00-\x1f\x7f]/.test(local)) return
  if (sep === '\\' ? /^[\\/]/.test(local) : local.includes('\\')) return
  for (const part of local.split(sep === '\\' ? /[\\/]/ : '/')) {
    if (part === '.') continue
    if (part === '..' || (sep === '\\' && (/[ .]$/.test(part) ||
      /^(con(in\$|out\$)?|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³]) *(\.|$)/i.test(part)))) return
  }
  const path = relative(folder, resolve(folder, file))
  if (path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)) return path
}

function sourceLocation(folder: string, target: string) {
  const location = /(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/i.exec(target)
  const line = location ? Number(location[1] ?? location[2]) : undefined
  const path = projectPath(folder, target.slice(0, location?.index))
  if (!path || (line !== undefined && (!Number.isSafeInteger(line) || line < 1))) throw new Error()
  return { path, line }
}

async function readProjectFile(folder: string, path: string) {
  // Do not follow a junction or symlink, even to check where it leads. Its
  // destination could be on a network share. The store supplies the real root.
  let parent = folder
  for (const part of path.split(sep).slice(0, -1)) {
    parent = join(parent, part)
    if (!(await lstat(parent)).isDirectory()) throw new Error()
  }
  const file = join(folder, path)
  const entry = await lstat(file, { bigint: true })
  if (!entry.isFile() || entry.nlink !== 1n) throw new Error()
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat({ bigint: true })
    // Windows lstat can omit the volume ID. Check both file identity and the
    // resolved name before reading from the handle in case the path changed.
    if ((entry.dev && info.dev !== entry.dev) || info.ino !== entry.ino || info.nlink !== 1n ||
        info.size > buffer.MAX_STRING_LENGTH || relative(file, await realpath(file))) throw new Error()
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

function decodeText(bytes: Buffer) {
  if (bytes.includes(0)) throw new Error()
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

// Check PNG chunk boundaries to avoid matching animation markers inside compressed data.
function staticPng(bytes: Buffer) {
  if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
      bytes.toString('latin1', 12, 16) !== 'IHDR') return false
  let hasData = false
  for (let offset = 8; offset + 12 <= bytes.length; offset += 12 + bytes.readUInt32BE(offset)) {
    const chunk = bytes.toString('latin1', offset + 4, offset + 8)
    if (chunk === 'acTL') return false
    if (chunk === 'IDAT') hasData = true
    if (chunk === 'IEND') return hasData
  }
  return false
}

function staticWebp(bytes: Buffer) {
  if (bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.readUInt32LE(4) !== bytes.length - 8 ||
      bytes.toString('latin1', 8, 12) !== 'WEBP' || bytes.length <= 20 ||
      bytes.readUInt32LE(16) > bytes.length - 20) return false
  const chunk = bytes.toString('latin1', 12, 16)
  // VP8X stores the animation flag in the second bit of its feature byte.
  return chunk === 'VP8 ' || chunk === 'VP8L' || (chunk === 'VP8X' && !(bytes[20] & 2))
}

// Passive previews and live browser previews use the same document checks.
export function openResultPreview(folder: string, target: unknown): Promise<PreviewContent>
export function openResultPreview(folder: string, target: unknown,
  register: (path: string, html: string) => string): Promise<PreviewContent & { url: string }>
export async function openResultPreview(folder: string, target: unknown,
  register?: (path: string, html: string) => string): Promise<PreviewContent> {
  try {
    if (typeof target !== 'string') throw new Error()
    const { path } = sourceLocation(folder, target)
    const extension = extname(path).toLowerCase()
    if (!['.html', '.htm', '.png', '.jpg', '.jpeg', '.webp'].includes(extension)) throw new Error()
    const bytes = await readProjectFile(folder, path)
    if (extension === '.html' || extension === '.htm') {
      const html = decodeText(bytes)
      if (!html.trim()) throw new Error()
      return register ? { kind: 'html', html, url: register(path, html) } : { kind: 'html', html }
    }
    const type = extension === '.png' ? 'png' : extension === '.webp' ? 'webp' : 'jpeg'
    if (type === 'png' && !staticPng(bytes)) throw new Error()
    if (type === 'webp' && !staticWebp(bytes)) throw new Error()
    if (type === 'jpeg' && (bytes.readUIntBE(0, 3) !== 0xffd8ff || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9)) {
      throw new Error()
    }
    return { kind: 'image', url: `data:image/${type};base64,${bytes.toString('base64')}` }
  } catch {
    throw new Error('Could not load this preview. Choose an HTML file or a static PNG, JPEG or WebP in this project.')
  }
}

const nonPublic = /(?:^|[._ -])(?:credentials?|secrets?|passwords?|private|api[-_]?keys?|env|server|backend|node_modules)(?:[._ -]|$)/i
const sharedAssets = /^(?:assets|public|static|styles|css|images|img|icons|fonts|media|scripts|js)$/i

export async function readPreviewAsset(folder: string, page: string, reference: string) {
  const path = projectPath(folder, reference)
  if (!path || path.split(sep).some(part => part.startsWith('.') || nonPublic.test(part))) throw new Error()
  // The page's own directory may have any layout. Above it, allow shared
  // web assets but never expose arbitrary sibling apps or a project entry script.
  const local = relative(dirname(page), path)
  if (local.startsWith('..' + sep)) {
    const parts = local.split(sep).filter(part => part !== '..')
    if (parts.length === 1 ? /\.m?js$/i.test(path) : !sharedAssets.test(parts[0])) throw new Error()
  }
  return readProjectFile(folder, path)
}

// Called only for a developer-selected source. Local files are never launched.
export async function openResultSource(folder: string, target: unknown,
  openWeb?: (href: string) => Promise<void>): Promise<ResultSource | null> {
  if (typeof target !== 'string' || !target.trim()) throw new Error('Invalid source.')
  if (/^https?:\/\//i.test(target)) {
    const url = URL.parse(target)
    if (!url || url.username || url.password || /[\s\\\x00-\x1f\x7f]/.test(target) || /^https?:\/\/\//i.test(target)) {
      throw new Error('Invalid source URL.')
    }
    if (!openWeb) throw new Error('Opening web links is unavailable.')
    await openWeb(url.href)
    return null
  }
  try {
    const { path, line } = sourceLocation(folder, target)
    return { path, text: decodeText(await readProjectFile(folder, path)), line }
  } catch {
    throw new Error('Could not preview this source. Choose a text file in this project.')
  }
}
