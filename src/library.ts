import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { withAdditions } from './additions'
import { checkGraph, loadGraph, saveJson, withSnapshot } from './graph-store'
import { validateHandoff } from './handoff'
import { activityAfterEdit, progressAfterEdit, progressForRun, settledActivity } from './plan'
import { checkProposalEdit, proposedGraph, reviewedGraph } from './proposals'
import {
  example, hasPending, interruptedUsage, updateUsage, type UsageAttempt, type Activity, type CanvasDoc, type Graph, type Library, type ModelSettings,
  type Progress, type RunMode, type Step,
} from './shared'

function readOptional(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('Could not open ' + path)
  }
}

function directory(path: string) {
  try {
    const folder = realpathSync.native(path)
    if (statSync(folder).isDirectory()) return folder
  } catch { /* The selected folder may have been moved or deleted. */ }
  throw new Error('Project folder unavailable. ' + path)
}

function createCanvas(projectId: string, graph?: Graph): CanvasDoc {
  const startId = randomUUID()
  return {
    id: randomUUID(), projectId, lastInteractedAt: Date.now(), progress: [], activity: [],
    graph: graph ?? {
      title: '', startId, edges: [],
      nodes: [{ id: startId, title: '', instruction: '', x: 0, y: 0 }],
    },
  }
}

function validTabs(ids: string[], tabs: unknown, activeId: unknown) {
  return Array.isArray(tabs) && new Set(tabs).size === tabs.length &&
    tabs.every(id => ids.includes(id)) && (tabs.length ? tabs.includes(activeId) : activeId === '')
}

function validProgress(event: Progress, node: Step | undefined, activity: Activity[]) {
  if (!node || !['running', 'stopped', 'failed', 'completed'].includes(event.status) ||
    (event.output !== undefined && typeof event.output !== 'string')) return false
  const { handoff } = event
  if (handoff === undefined) return true
  try {
    validateHandoff(node.instruction, handoff)
  } catch { return false }
  if (event.status !== 'running' && handoff.steps.some(step => step.status === 'running')) return false
  if (event.status === 'completed' && (!event.output?.trim() ||
    handoff.steps.some(step => step.status !== 'completed'))) return false
  // Peer messages and model output cannot grant a resumed worker new permissions.
  return handoff.developerSteering?.every(text => activity.some(item =>
    item.nodeId === event.nodeId && item.kind === 'steer' && !item.sender && item.text === text)) ?? true
}

function interruptProgress(event: Progress): Progress {
  if (event.status !== 'running') return event
  const stopped: Progress = { ...event, status: 'stopped' }
  if (event.handoff) stopped.handoff = {
    ...event.handoff,
    steps: event.handoff.steps.map(step => step.status === 'running' ? { ...step, status: 'stopped' } : step),
  }
  return stopped
}

// Keep all disk writes in the main process. A node's result and any generated cards
// are a single atomic document update, independent of the visible tab or renderer.
export class LibraryStore {
  readonly data: Library
  private readonly index: string
  private readonly activityPrefixes = new Map<string, string>()

  constructor(private readonly profile: string, initialFolder: string) {
    this.index = join(profile, 'library.json')
    const manifest = readOptional(this.index)
    if (manifest === undefined) {
      const legacy = readOptional(join(profile, 'workspace.json')) as { workspace: string } | undefined
      const folder = legacy === undefined ? initialFolder : legacy?.workspace
      if (typeof folder !== 'string' || !isAbsolute(folder)) throw new Error('Invalid saved workspace folder.')
      const project = { id: randomUUID(), folder }
      const graph = loadGraph(profile)
      const canvas = createCanvas(project.id, graph ?? example)
      if (graph) canvas.lastInteractedAt = statSync(join(profile, 'graph.json')).mtime.getTime()
      this.data = { projects: [project], canvases: [canvas], tabs: [canvas.id], activeId: canvas.id }
      this.write(canvas)
      this.saveIndex(this.data)
      return
    }
    const { projects, canvases: ids, tabs, activeId } = manifest as Omit<Library, 'canvases'> & { canvases: string[] }
    if (!Array.isArray(projects) || !projects.every(p =>
      typeof p?.id === 'string' && typeof p.folder === 'string' && isAbsolute(p.folder)) ||
      new Set(projects.map(p => p.id)).size !== projects.length ||
      !Array.isArray(ids) || !ids.every(id => typeof id === 'string' && /^[\w-]+$/.test(id)) ||
      new Set(ids).size !== ids.length || !validTabs(ids, tabs, activeId)) {
      throw new Error('Invalid project library at ' + this.index)
    }
    const canvases = ids.map(id => {
      const path = join(this.folder(id), 'canvas.json')
      const doc = readOptional(path) as CanvasDoc | undefined
      if (!doc || doc.id !== id || !projects.some(p => p.id === doc.projectId) ||
        !Array.isArray(doc.progress) || !Array.isArray(doc.activity)) throw new Error('Invalid canvas at ' + path)
      checkGraph(doc.graph)
      const tasks = new Map(doc.graph.nodes.filter(n => !n.additionOf && !n.rejected).map(n => [n.id, n]))
      if ((hasPending(doc.graph) && (doc.progress.length || doc.activity.length)) ||
        (doc.usageAttempts !== undefined && (!Array.isArray(doc.usageAttempts) ||
          !doc.usageAttempts.every(a => typeof a?.attemptId === 'string' && typeof a.nodeId === 'string' &&
            (a.stepIndex === undefined || (Number.isSafeInteger(a.stepIndex) && a.stepIndex >= 0)) &&
            ['running', 'stopped', 'failed', 'completed'].includes(a.status)))) ||
        !doc.activity.every(a => tasks.has(a?.nodeId) && typeof a.id === 'string' && typeof a.text === 'string') ||
        !doc.progress.every(p => validProgress(p, tasks.get(p?.nodeId), doc.activity))) {
        throw new Error('Invalid checkpoint at ' + path)
      }
      // Older canvases have only a file timestamp. Read it before recovering interrupted runs.
      if (!Number.isFinite(doc.lastInteractedAt)) doc.lastInteractedAt = statSync(path).mtime.getTime()
      return doc
    })
    this.data = { projects, canvases, tabs, activeId }
    for (const canvas of canvases) this.interrupt(canvas.id)
  }

  private folder(id: string) {
    return join(this.profile, 'canvases', id)
  }

  private saveIndex(data: Library) {
    saveJson(this.index, { ...data, canvases: data.canvases.map(c => c.id) })
    Object.assign(this.data, data)
  }

  private write(doc: CanvasDoc, previous?: CanvasDoc) {
    const folder = this.folder(doc.id)
    const commit = () => saveJson(join(folder, 'canvas.json'), doc)
    if (!previous) mkdirSync(folder, { recursive: true })
    if (previous && doc.graph !== previous.graph) withSnapshot(folder, previous.graph, commit)
    else commit()
    if (previous) Object.assign(previous, doc)
  }

  canvas(id: unknown) {
    const canvas = this.data.canvases.find(item => item.id === id)
    if (!canvas) throw new Error('Unknown canvas.')
    return canvas
  }

  project(id: unknown) {
    const project = this.data.projects.find(item => item.id === id)
    if (!project) throw new Error('Unknown project.')
    return project
  }

  workspace(canvasId: string) {
    return this.projectFolder(this.canvas(canvasId).projectId)
  }

  projectFolder(projectId: string) {
    const path = this.project(projectId).folder
    const folder = directory(path)
    if (relative(path, folder)) throw new Error('The project path has changed. Choose the folder again.')
    return folder
  }

  openProject(path: string) {
    const folder = directory(path)
    const known = this.data.projects.find(p => !relative(p.folder, folder))
    const project = known ?? { id: randomUUID(), folder }
    const { activeId, tabs, canvases, projects } = this.data
    const existing = [activeId, ...tabs].map(id => canvases.find(c => c.id === id))
      .find(c => c?.projectId === project.id) ?? canvases.find(c => c.projectId === project.id)
    const canvas = existing ?? createCanvas(project.id)
    if (existing) this.interact(canvas.id)
    else this.write(canvas)
    this.saveIndex({
      projects: known ? projects : [...projects, project],
      canvases: existing ? canvases : [...canvases, canvas],
      tabs: tabs.includes(canvas.id) ? tabs : [...tabs, canvas.id],
      activeId: canvas.id,
    })
    return { project, canvas }
  }

  newCanvas(projectId: unknown, modelSettings?: ModelSettings) {
    const canvas = createCanvas(this.project(projectId).id)
    if (modelSettings) Object.assign(canvas.graph.nodes[0], { modelSettings, inheritedModelSettings: modelSettings })
    return this.addCanvas(canvas, canvas.id)
  }

  proposeCanvas(projectId: string, input: unknown) {
    const canvas = createCanvas(this.project(projectId).id, proposedGraph(input))
    return this.addCanvas(canvas, this.data.activeId || canvas.id)
  }

  private addCanvas(canvas: CanvasDoc, activeId: string) {
    this.write(canvas)
    this.saveIndex({
      ...this.data, canvases: [...this.data.canvases, canvas],
      tabs: [...this.data.tabs, canvas.id], activeId,
    })
    return canvas
  }

  reviewCanvas(id: string, decision: unknown, nodeId?: unknown, settings?: ModelSettings): CanvasDoc {
    const canvas = this.canvas(id)
    this.updateGraph(canvas, reviewedGraph(canvas.graph, decision, nodeId, settings))
    return canvas
  }

  setTabs(tabs: unknown, activeId: unknown) {
    if (!validTabs(this.data.canvases.map(c => c.id), tabs, activeId)) throw new Error('Invalid canvas tabs.')
    this.saveIndex({ ...this.data, tabs: tabs as string[], activeId: activeId as string })
  }

  interact(id: unknown) {
    const canvas = this.canvas(id)
    const lastInteractedAt = Date.now()
    // Keep streaming activity transient until the next checkpoint or interruption.
    if (canvas.progress.some(p => p.status === 'running')) canvas.lastInteractedAt = lastInteractedAt
    else this.write({ ...canvas, lastInteractedAt }, canvas)
  }

  edit(id: string, graph: Graph) {
    const canvas = this.canvas(id)
    if (isDeepStrictEqual(canvas.graph, graph)) return
    checkProposalEdit(canvas.graph, graph)
    this.updateGraph(canvas, graph)
  }

  private updateGraph(canvas: CanvasDoc, graph: Graph) {
    const progress = progressAfterEdit(canvas.graph, graph, canvas.progress)
    const activity = activityAfterEdit(graph, canvas.activity)
    this.write({ ...canvas, graph, progress, activity, lastInteractedAt: Date.now() }, canvas)
  }

  begin(id: string, mode: RunMode) {
    const canvas = this.canvas(id)
    const prior = canvas.progress
    this.write({ ...canvas, progress: progressForRun(canvas.graph, prior, mode) }, canvas)
    // Codex can reuse item IDs across runs. Keep each run's streaming updates together.
    this.activityPrefixes.set(id, randomUUID() + ':')
    return prior
  }

  activity(id: string, event: Activity) {
    // Deltas are transient until the next checkpoint. Avoid writing per token.
    const { activity, progress } = this.canvas(id)
    const item = { ...event, id: (this.activityPrefixes.get(id) ?? '') + event.id }
    const index = activity.findLastIndex(a => a.nodeId === item.nodeId && a.id === item.id)
    if (index < 0) activity.push(item)
    else activity[index] = item
    // Confirmed user guidance must survive a close before this step returns.
    if (index < 0 && item.kind === 'steer' && !item.sender) {
      const running = progress.find(p => p.nodeId === item.nodeId && p.status === 'running')
      if (running?.handoff) {
        const developerSteering = [...(running.handoff.developerSteering ?? []), item.text]
        this.checkpoint(id, { ...running, handoff: { ...running.handoff, developerSteering } })
      }
    }
    return item
  }

  usage(id: string, event: UsageAttempt) {
    const canvas = this.canvas(id)
    this.write({ ...canvas, usageAttempts: updateUsage(canvas.usageAttempts, event) }, canvas)
  }

  checkpoint(id: string, event: Progress) {
    const canvas = this.canvas(id)
    const graph = event.additions?.length ? withAdditions(canvas.graph, event.nodeId, event.additions) : canvas.graph
    const changed = graph !== canvas.graph
    const progress = [...canvas.progress.filter(p => p.nodeId !== event.nodeId), event]
    this.write({ ...canvas, graph, progress }, canvas)
    return changed ? graph : undefined
  }

  interrupt(id: string) {
    const canvas = this.canvas(id)
    if (!canvas.progress.some(p => p.status === 'running') && !canvas.activity.some(a => a.status === 'running') &&
      !canvas.usageAttempts?.some(a => a.status === 'running')) return
    this.write({
      ...canvas,
      usageAttempts: interruptedUsage(canvas.usageAttempts),
      progress: canvas.progress.map(interruptProgress),
      activity: settledActivity(canvas.activity),
    }, canvas)
  }
}
