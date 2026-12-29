import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { commitId } from './git-worktree'
import { saveJson } from './graph-store'
import { checkProjectPins } from './project-pins'
import { validModelPreferences, validResultOrigin, type CanvasDoc, type Experiment, type Library, type Project } from './shared'

type Index = Omit<Library, 'canvases'> & { canvases: string[] }

// A missing or moved checkout must not prevent opening the library.
export function validExperiment(experiment: Experiment) {
  const checkout = experiment?.checkout
  return typeof checkout?.root === 'string' && isAbsolute(checkout.root) &&
    typeof checkout.gitDir === 'string' && isAbsolute(checkout.gitDir) &&
    typeof checkout.revision === 'string' && commitId.test(checkout.revision) &&
    [checkout.branch, checkout.identity, experiment.projectId].every(
      value => typeof value === 'string' && value.trim()) && validResultOrigin(experiment.origin)
}

export function validAutoCompleteDays(days: unknown): days is number | undefined {
  return days === undefined || (typeof days === 'number' && Number.isSafeInteger(days) && days > 0)
}

function regularFile(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error('Unsafe library file at ' + path)
  return !!entry
}

function readIndex(path: string): Index | null | undefined {
  if (!regularFile(path)) return undefined
  // Distinguish invalid JSON from a read failure. Never replace a file we cannot read.
  const text = readFileSync(path, 'utf8')
  try { return JSON.parse(text) } catch { return null }
}

function canvasId(id: unknown): id is string {
  return typeof id === 'string' && /^[\w-]+$/.test(id)
}

function cleanIndex(raw: Index, docs: CanvasDoc[], backup?: Index): Index {
  const ids = new Set((Array.isArray(raw.canvases) ? raw.canvases : backup?.canvases ?? []).filter(canvasId))
  const unavailable = new Set(ids)
  for (const doc of docs) unavailable.delete(doc.id)
  const projects: Project[] = []
  const seen = new Set<string>()
  for (const project of Array.isArray(raw.projects) ? raw.projects : backup?.projects ?? []) {
    if (typeof project?.id !== 'string' || !project.id.trim() || seen.has(project.id)) continue
    const { id, folder, experiment, modelPreferences, pins } = project
    if (typeof folder !== 'string' || folder.includes('\0') || (folder !== '' && !isAbsolute(folder)) ||
        (experiment !== undefined && (!folder || !validExperiment(experiment)))) continue
    seen.add(id)
    const safe: Project = { id, folder }
    if (experiment) safe.experiment = experiment
    const previous = () => backup?.projects.find(p => p.id === id && p.folder === folder)
    const settings = validModelPreferences(modelPreferences) ? modelPreferences : previous()?.modelPreferences
    if (settings) safe.modelPreferences = settings
    if (pins !== undefined) {
      for (const candidate of [pins, previous()?.pins]) {
        if (candidate === undefined) continue
        try {
          checkProjectPins({ ...safe, pins: candidate }, docs, unavailable)
          safe.pins = candidate
          break
        } catch { /* Only accept pins validated against the current canvases. */ }
      }
    }
    projects.push(safe)
  }
  const open = new Set((Array.isArray(raw.tabs) ? raw.tabs : backup?.tabs ?? []).filter(id => ids.has(id)))
  const pinned = new Set(Array.isArray(raw.pinnedTabs) ? raw.pinnedTabs.filter(id => open.has(id)) : [])
  const tabs = [...open].sort((a, b) => Number(pinned.has(b)) - Number(pinned.has(a)))
  const activeId = open.has(raw.activeId) ? raw.activeId : tabs.at(-1) ?? ''
  const index: Index = { projects, canvases: [...ids], tabs, activeId }
  if (pinned.size) index.pinnedTabs = tabs.slice(0, pinned.size)
  const { autoCompleteDays, lastCanvasProjectId } = raw
  if (autoCompleteDays !== undefined && validAutoCompleteDays(autoCompleteDays)) index.autoCompleteDays = autoCompleteDays
  if (projects.some(p => p.id === lastCanvasProjectId && p.modelPreferences?.lastCanvas)) {
    index.lastCanvasProjectId = lastCanvasProjectId
  }
  return index
}

// Read each document once, including saves interrupted between canvas.json and library.json.
function scan<T>(root: string, load: (path: string, id: string) => T) {
  const files = new Map<string, T>()
  const entry = lstatSync(root, { throwIfNoEntry: false })
  if (!entry) return
  if (!entry.isDirectory()) throw new Error('Invalid canvas directory at ' + root)
  const entries = readdirSync(root, { withFileTypes: true })
  if (!entries.length) return
  for (const dir of entries) {
    if (!dir.isDirectory() || !canvasId(dir.name)) continue
    const path = join(root, dir.name, 'canvas.json')
    try {
      if (regularFile(path)) files.set(dir.name, load(path, dir.name))
    } catch {
      // Leave the original file and its history intact for later repair.
      console.error('Could not open saved canvas ' + dir.name)
    }
  }
  return files
}

export class LibraryIndex {
  private readonly path: string
  private readonly backup: string
  private primary?: Index | null
  private mirror?: Index | null

  constructor(private readonly profile: string) {
    this.path = join(profile, 'library.json')
    this.backup = join(profile, 'library.backup.json')
  }

  open<T extends { doc: CanvasDoc }>(load: (path: string, id: string) => T) {
    this.primary = readIndex(this.path)
    try { this.mirror = readIndex(this.backup) } catch { this.mirror = null }
    const files = scan(join(this.profile, 'canvases'), load)
    // Only genuinely new or pre-library profiles may import workspace.json and graph.json.
    if (this.primary === undefined && this.mirror === undefined && !files) return
    const documents = files ?? new Map<string, T>()
    const docs = Array.from(documents.values(), item => item.doc)
    const empty: Index = { projects: [], canvases: [], tabs: [], activeId: '' }
    // When the primary is lost, repair the fallback itself before resorting to a disk-only rebuild.
    // Only an intact backup may supply missing records to an otherwise usable primary.
    const primary = docs.length && isDeepStrictEqual(this.primary, empty) ? undefined : this.primary
    const candidate = this.mirror && !isDeepStrictEqual(primary, this.mirror) ? cleanIndex(this.mirror, docs) : undefined
    const backup = !Array.isArray(primary?.projects) || !Array.isArray(primary?.canvases) ||
      isDeepStrictEqual(candidate, this.mirror) ? candidate : undefined
    let source = primary ?? backup ?? empty
    if (backup && (!Array.isArray(source.projects) || !Array.isArray(source.canvases) ||
        !Array.isArray(source.tabs) || typeof source.activeId !== 'string')) {
      // Recover absent fields only on a damaged index. A healthy save can intentionally remove pins or preferences.
      source = { ...backup, ...source }
    }
    const ids = new Set(Array.isArray(source.canvases) ? source.canvases : backup?.canvases ?? [])
    for (const id of documents.keys()) ids.add(id)
    const index = cleanIndex({ ...source, canvases: [...ids] }, docs, backup)
    const projects = new Map(index.projects.map(p => [p.id, p]))
    for (const { id, projectId, run } of docs) {
      let project = projects.get(projectId)
      if (!project) {
        const saved = backup?.projects.find(p => p.id === projectId)
        const usable = saved?.folder && !index.projects.some(p => p.folder && !relative(p.folder, saved.folder))
        project = usable ? { ...saved } : { id: projectId, folder: '' }
        projects.set(projectId, project)
        index.projects.push(project)
      }
      // A run records a historical path. It can disprove a mapping, never grant folder access.
      if (project.folder && run && run.projectId === projectId && run.canvasId === id && relative(run.folder, project.folder)) {
        project.folder = ''
        delete project.experiment
      }
    }
    this.save(index)
    return { index, documents }
  }

  save(index: Index) {
    if (!isDeepStrictEqual(this.primary, index)) {
      saveJson(this.path, index)
      this.primary = index
    }
    if (!index.projects.length && !index.canvases.length && index.autoCompleteDays === undefined && !this.mirror) return
    if (isDeepStrictEqual(this.mirror, index)) return
    try {
      regularFile(this.backup)
      saveJson(this.backup, index)
      this.mirror = index
    } catch {
      // The primary is committed. Retain the previous fallback and retry at the next save or open.
      console.error('Could not update the library backup.')
    }
  }
}
