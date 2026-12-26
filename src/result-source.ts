import { shell } from 'electron'
import { constants as buffer } from 'node:buffer'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export type ResultSource = { path: string; text: string; line?: number }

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

async function preview(folder: string, target: string): Promise<ResultSource> {
  const location = /(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/i.exec(target)
  const line = location ? Number(location[1] ?? location[2]) : undefined
  const path = projectPath(folder, target.slice(0, location?.index))
  if (!path || (line !== undefined && (!Number.isSafeInteger(line) || line < 1))) throw new Error()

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
    const bytes = await handle.readFile()
    if (bytes.includes(0)) throw new Error()
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { path, text, line }
  } finally {
    await handle.close()
  }
}

// Called only for a developer-selected source. Local files are never launched.
export async function openResultSource(folder: string, target: unknown,
  openWeb = (href: string) => shell.openExternal(href)): Promise<ResultSource | null> {
  if (typeof target !== 'string' || !target.trim()) throw new Error('Invalid source.')
  if (/^https?:\/\//i.test(target)) {
    const url = URL.parse(target)
    if (!url || url.username || url.password || /[\s\\\x00-\x1f\x7f]/.test(target) || /^https?:\/\/\//i.test(target)) {
      throw new Error('Invalid source URL.')
    }
    await openWeb(url.href)
    return null
  }
  try {
    return await preview(folder, target)
  } catch {
    throw new Error('Could not preview this source. Choose a text file in this project.')
  }
}
