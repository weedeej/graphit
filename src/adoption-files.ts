import {
  chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { workingFile, type WorkingFile } from './git-review'

export type { WorkingFile }
export type AdoptionEdit = { path: string; before: WorkingFile; next?: Buffer | string; mode?: number }

// Conflict messages are shared with external clients. Keep system errors and absolute paths out of them.
export class AdoptionConflict extends Error {}

const stale = 'Local files changed. Review the combined diff again.'
const unsafe = 'Adoption requires regular files inside the checkout. Check for links, nested repositories or unsafe paths.'

function partsOf(path: string) {
  const parts = path.split('/')
  if (Buffer.from(path).toString() !== path || parts.some(part =>
    !part || /[\\\0]/.test(part) || /^(?:\.{1,2}|\.git)$/i.test(part) ||
    (sep === '\\' && (/[<>:"|?*\x00-\x1f\x7f]|[ .]$/.test(part) ||
      /^(?:git~1|con(?:in\$|out\$)?|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³]) *(?:\.|$)/i.test(part))))) {
    throw new AdoptionConflict(unsafe)
  }
  return parts
}

// Compare directory prefixes as well as leaves. Two valid alternatives can
// select a file and a directory at the same path, or disagree about casing.
export function validateAdoptionPaths(paths: string[]) {
  const names = new Map<string, string>()
  for (const path of paths) {
    let parent = ''
    const parts = partsOf(path)
    for (const [i, part] of parts.entries()) {
      const name = parent + part
      const id = name.normalize().toUpperCase()
      const leaf = i === parts.length - 1
      parent = name + '/'
      if (names.has(id) && (leaf || names.get(id) !== parent)) {
        throw new AdoptionConflict('Selected paths conflict at ' + name + '. Choose compatible files.')
      }
      names.set(id, leaf ? name : parent)
    }
  }
}

function directoryId(folder: string, name?: string) {
  const stat = lstatSync(folder, { bigint: true, throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isDirectory()) throw new Error(unsafe)
  const real = realpathSync.native(folder)
  if (relative(folder, real) || (name && basename(real) !== name)) throw new Error(unsafe)
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/')
}

function nestedRepository(folder: string) {
  const entry = (name: string) => lstatSync(join(folder, name), { throwIfNoEntry: false })
  return !!entry('.git') || (entry('HEAD')?.isFile() && entry('objects')?.isDirectory() && entry('refs')?.isDirectory())
}

// Missing parents are allowed in a preview. Bind absence to the nearest
// existing directory. During apply ignore only directories this batch created.
function inspect(root: string, path: string, created?: Map<string, string>, create = false): WorkingFile {
  const parts = partsOf(path)
  let folder = root
  let anchor = isAbsolute(root) && (sep !== '\\' || /^[a-z]:[\\/]/i.test(root)) && directoryId(root)
  if (!anchor) throw new Error(unsafe)
  for (const part of parts.slice(0, -1)) {
    folder = join(folder, part)
    let id = directoryId(folder, part)
    if (!id) {
      if (!created) return { key: 'missing/' + anchor, mode: 0 }
      if (!create || created.has(folder)) throw new Error(stale)
      mkdirSync(folder)
      id = directoryId(folder, part)
      if (!id) throw new Error(stale)
      created.set(folder, id)
    }
    if (nestedRepository(folder)) throw new Error(unsafe)
    if (created?.has(folder)) {
      if (created.get(folder) !== id) throw new Error(stale)
    } else anchor = id
  }
  const file = workingFile(root, path)
  if (!file.bytes) return { key: 'missing/' + anchor, mode: 0 }
  if (basename(realpathSync.native(join(root, path))) !== parts.at(-1)) throw new Error(unsafe)
  return file
}

export function adoptionFile(root: string, path: string): WorkingFile {
  try { return inspect(root, path) } catch { throw new AdoptionConflict(unsafe) }
}

type Entry = {
  edit: AdoptionEdit
  file: string
  temp: string
  id: string
  original: string
  replacement: string
  claimed?: boolean
  installed?: string
}

// Never unlink a competing editor's file. Recheck our file after moving it
// aside, exactly as when claiming the original. Restore without replacement.
function rollback(entry: Entry) {
  const { file, temp, original, installed, claimed } = entry
  if (installed) {
    const removed = join(temp, 'removed')
    renameSync(file, removed)
    try {
      if (workingFile(temp, 'removed').key !== installed) throw new Error(stale)
    } catch (error) {
      linkSync(removed, file)
      unlinkSync(removed)
      throw error
    }
    unlinkSync(removed)
  }
  if (claimed) {
    linkSync(original, file)
    unlinkSync(original)
  }
}

// Keep a same-filesystem recovery copy of every original until the entire
// batch is installed. All links into the checkout fail if a path now exists.
export function applyAdoptionFiles(root: string, edits: AdoptionEdit[]) {
  validateAdoptionPaths(edits.map(edit => edit.path))
  for (const { path, before, next } of edits) {
    if ((!before.bytes && next === undefined) || adoptionFile(root, path).key !== before.key) throw new Error(stale)
  }

  const created = new Map<string, string>()
  const entries: Entry[] = []
  let complete = false, failure: unknown
  try {
    for (const edit of edits) {
      const { path, before, next } = edit
      if (inspect(root, path, created, true).key !== before.key) throw new Error(stale)
      const file = join(root, path)
      const temp = mkdtempSync(join(dirname(file), '.graphit-adopt-'))
      const original = join(temp, 'original'), replacement = join(temp, 'replacement')
      const id = directoryId(temp)
      if (!id) throw new Error(stale)
      entries.push({ edit, file, temp, id, original, replacement })
      // Probe hard links before moving any original, even for a deletion.
      const mode = edit.mode ?? (before.mode || 0o644)
      writeFileSync(replacement, next ?? '', { flag: 'wx', mode, flush: true })
      const probe = join(temp, 'probe')
      linkSync(replacement, probe)
      unlinkSync(probe)
      chmodSync(replacement, mode)
    }

    for (const entry of entries) {
      const { edit: { path, before, next }, file, temp, original, replacement } = entry
      if (inspect(root, path, created).key !== before.key || directoryId(temp) !== entry.id) throw new Error(stale)
      if (before.bytes) {
        renameSync(file, original)
        entry.claimed = true
        if (workingFile(temp, 'original').key !== before.key) throw new Error(stale)
      }
      if (next !== undefined) {
        const { bytes, key } = workingFile(temp, 'replacement')
        if (!bytes?.equals(Buffer.from(next))) throw new Error(stale)
        linkSync(replacement, file)
        entry.installed = key
        unlinkSync(replacement)
      }
    }
    for (const { edit, installed, claimed, temp, id } of entries) {
      const current = inspect(root, edit.path, created)
      if (directoryId(temp) !== id || (installed ? current.key !== installed : current.bytes) ||
          (claimed && workingFile(temp, 'original').key !== edit.before.key)) throw new Error(stale)
    }
    complete = true
  } catch (error) {
    failure = error
  }

  const preserved: string[] = []
  for (const entry of entries.reverse()) {
    const { temp, original, replacement } = entry
    try {
      if (directoryId(temp) !== entry.id) throw new Error(stale)
      if (!complete) rollback(entry)
      else if (entry.claimed) unlinkSync(original)
      for (const file of [replacement, join(temp, 'probe')]) {
        if (lstatSync(file, { throwIfNoEntry: false })) unlinkSync(file)
      }
      rmdirSync(temp)
    } catch { preserved.push(temp) }
  }
  if (!complete) {
    for (const [folder, id] of [...created].reverse()) {
      try { if (directoryId(folder) === id) rmdirSync(folder) } catch { /* Keep nonempty folders. */ }
    }
  }
  if (preserved.length) {
    const outcome = complete ? 'Changes were applied.' : 'Local files changed during adoption.'
    throw new Error(outcome + ' Check the recovery folders at ' + preserved.join(', '))
  }
  if (!complete) {
    if (failure instanceof Error && failure.message === stale) throw failure
    throw new Error('Could not safely apply the changes. Check permissions and review the combined diff again.')
  }
}
