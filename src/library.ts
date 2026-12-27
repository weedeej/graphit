import { createHmac, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { withAdditions } from './additions'
import type { BuildDecision } from './build-needs'
import type { DesktopBuild } from './desktop-builds'
import { commitId, verifyWorktree } from './git-worktree'
import { checkGraph, loadGraph, migrateSavedGraph, saveJson, withSnapshot } from './graph-store'
import type { GitReviewState } from './git-review'
import { gitReviewKey, type GitReviewFile } from './git-types'
import { validateHandoff } from './handoff'
import { interactionDays } from './interaction-time'
import { chooseModel, inheritedSelection } from './model-preferences'
import { referenceTargets } from './node-context'
import { activityAfterEdit, interruptProgress, runOrder, settledActivity } from './plan'
import { checkPinDraft, checkProjectPins, validPinSource, type PinSource, type ProjectPin } from './project-pins'
import { checkProposalEdit, proposedGraph, reviewedGraph } from './proposals'
import { validResultEvidence, validResultNotes, type ResultEvidence } from './result-evidence'
import { migrateReferenceKeys, referenceKey } from './run-references'
import {
  advanceRun, beginRun, canContinueAppRestart, canRelaunchApp, pendingAppRestarts, recoverInputs, settleRun,
  validBuildDecisions, validDecision, validRun,
  type AppRestartRequest, type PendingDecision,
} from './run-state'
import {
  example, interruptedUsage, normalizeCanvasGroups, updateUsage, validResultOrigin, type UsageAttempt, type Activity,
  type CanvasDoc, type Experiment, type Graph, type Library, type ModelSettings,
  type Progress, type Project, type RunMode, type Step,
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

function resultProposal(projectId: string, instruction: unknown, evidence: unknown, branch?: string) {
  if (!validResultEvidence(evidence)) throw new Error('Invalid result evidence.')
  const title = branch ?? (evidence.failed ? 'Follow up on failed check' : 'Follow-up')
  const graph = proposedGraph({ title, nodes: [{ id: 'follow-up', title, instruction }], edges: [] })
  // Only developer actions can attach evidence. Agent proposals still use the closed schema.
  graph.nodes[0].resultEvidence = evidence
  return createCanvas(projectId, graph)
}

// A missing or moved checkout must not prevent opening the library.
function validExperiment(experiment: Experiment) {
  const checkout = experiment?.checkout
  return typeof checkout?.root === 'string' && isAbsolute(checkout.root) &&
    typeof checkout.gitDir === 'string' && isAbsolute(checkout.gitDir) &&
    typeof checkout.revision === 'string' && commitId.test(checkout.revision) &&
    [checkout.branch, checkout.identity, experiment.projectId].every(
      value => typeof value === 'string' && value.trim()) && validResultOrigin(experiment.origin)
}

function validTabs(ids: string[], tabs: unknown, activeId: unknown) {
  return Array.isArray(tabs) && new Set(tabs).size === tabs.length &&
    tabs.every(id => ids.includes(id)) && (tabs.length ? tabs.includes(activeId) : activeId === '')
}

function validAutoCompleteDays(days: unknown): days is number | undefined {
  return days === undefined || (typeof days === 'number' && Number.isSafeInteger(days) && days > 0)
}

function validProgress(event: Progress, node: Step | undefined, activity: Activity[]) {
  if (!node || !['running', 'stopped', 'failed', 'completed'].includes(event.status) ||
    (event.output !== undefined && typeof event.output !== 'string')) return false
  if (event.resultNotes !== undefined && (event.status === 'running' || !event.output ||
    !validResultNotes(event.resultNotes, event.output))) return false
  if (event.resultRevisions !== undefined && (event.status === 'running' || !Array.isArray(event.resultRevisions) ||
    !event.resultRevisions.every(r => typeof r?.root === 'string' && isAbsolute(r.root) &&
      typeof r.head === 'string' && commitId.test(r.head)))) return false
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

function settled(canvas: CanvasDoc, stop = false): CanvasDoc {
  if (canvas.run?.status !== 'running' && !canvas.progress.some(p => p.status === 'running') &&
    !canvas.activity.some(a => a.status === 'running') && !canvas.usageAttempts?.some(a => a.status === 'running')) {
    return canvas
  }
  let graph = canvas.graph
  const progress = canvas.progress.map(event => {
    const next = interruptProgress(event)
    // Stop replaces the runner's final result. Reopening must never add cards.
    if (stop && event.status === 'running' && event.handoff && next.additions?.length) {
      graph = withAdditions(graph, event.nodeId, next.additions)
    }
    return next
  })
  return {
    ...canvas, graph, progress,
    ...(canvas.run?.status === 'running' && { run: settleRun(canvas.run, stop) }),
    ...(canvas.usageAttempts && { usageAttempts: interruptedUsage(canvas.usageAttempts) }),
    activity: settledActivity(canvas.activity),
  }
}

// A 0.1.28 profile can include prompt and steering receipts. Never carry
// those instructions forward. Its launcher spent the receipt before relaunch,
// so a checked, finished task in a legacy marker still needs confirmation.
function migrateRestarts(doc: CanvasDoc) {
  const { run } = doc
  if (!run || !Array.isArray(run.nodes)) return false
  let changed = false
  for (const node of run.nodes) {
    if (node && 'restartSteering' in node) {
      delete node.restartSteering
      changed = true
    }
  }
  if (Array.isArray(run.appRestarts) && Array.isArray(run.graph?.nodes)) {
    run.appRestarts = run.appRestarts.filter(record => {
      if (!record) return true
      if (['prompt', 'steering', 'both'].includes(record.source)) {
        changed = true
        if (!run.graph.nodes.some(node => node?.id === record.nodeId && node.restartApp === true)) return false
        record.source = 'manual'
      }
      const complete = run.nodes.some(node => node?.nodeId === record.nodeId && node.status === 'completed')
      if (record.state === 'pending' && !complete) {
        changed = true
        return false
      }
      if (record.state === 'consumed' && 'relaunchFailed' in record && record.relaunchFailed === true) {
        changed = true
        delete record.relaunchFailed
        // Historical failures can refer to an attempt since superseded.
        // Only the last attempt of a completed task can be recovered.
        const node = run.nodes.find(node => node?.nodeId === record.nodeId)
        if (!complete || node?.attemptIds?.at(-1) !== record.attemptId) return false
        record.dispatchId = run.dispatchId
        record.state = 'failed'
      }
      return true
    })
  }
  return changed
}

function migrateSavedInputs(doc: CanvasDoc, canvases: CanvasDoc[]) {
  const { graph, run } = doc
  let changed = migrateSavedGraph(graph)
  if (doc.groups !== undefined) {
    const groups = normalizeCanvasGroups(graph, doc.groups)
    if (!isDeepStrictEqual(doc.groups, groups)) {
      doc.groups = groups
      changed = true
    }
  }
  if (run) {
    if (migrateReferenceKeys(doc, canvases)) changed = true
    if (migrateSavedGraph(run.graph)) changed = true
    if ('preferences' in run) {
      delete run.preferences
      changed = true
    }
  }
  return changed
}

type RestartMarker = { canvasId: string; digest: string }

function desktopProof(token: string, { path, proof }: DesktopBuild, markers: RestartMarker[]) {
  return createHmac('sha256', token).update(JSON.stringify([path, proof, markers])).digest('hex')
}

function restoredCanvas(doc: CanvasDoc) {
  if (!doc.usageAttempts) return settled(doc)
  // Old records may contain repeated cumulative snapshots. Never add their
  // counts together or let a late running snapshot revive a finished attempt.
  const attempts = new Map<string, UsageAttempt>()
  for (const attempt of doc.usageAttempts) {
    const previous = attempts.get(attempt.attemptId)
    if (previous && (previous.nodeId !== attempt.nodeId || previous.stepIndex !== attempt.stepIndex)) {
      throw new Error('Invalid checkpoint. Conflicting usage attempts.')
    }
    if (!previous || previous.status === 'running') attempts.set(attempt.attemptId, { ...previous, ...attempt })
  }
  return settled({ ...doc, usageAttempts: [...attempts.values()] })
}

function accepts(canvas: CanvasDoc, dispatchId?: string, nodeId?: string, attempt?: UsageAttempt) {
  const { run } = canvas
  if (dispatchId !== undefined && run?.dispatchId !== dispatchId) return false
  if (run) {
    if (run.status !== 'running') return false
    if (nodeId !== undefined) {
      if (typeof run.mode === 'object' && nodeId !== run.mode.retry) return false
      const node = run.nodes.find(n => n.nodeId === nodeId)
      if (node?.status !== 'ready' && node?.status !== 'running') return false
    }
  }
  if (attempt) {
    const previous = canvas.usageAttempts?.find(a => a.attemptId === attempt.attemptId)
    if (attempt.nodeId !== nodeId || (previous && (previous.status !== 'running' ||
      previous.nodeId !== nodeId || previous.stepIndex !== attempt.stepIndex))) return false
  }
  return true
}

// A finished attempt can advance a handoff even while the node stays running.
// Reject the checkpoint so the scheduler cannot publish success or start children.
function requireResolvedDecisions(canvas: CanvasDoc, nodeId: string) {
  if (canvas.run?.pendingDecisions.some(decision => decision.nodeId === nodeId)) {
    throw new Error('This task is still waiting for a decision.')
  }
}

// Keep all disk writes in the main process. A node's result and any generated cards
// are a single atomic document update, independent of the visible tab or renderer.
export class LibraryStore {
  readonly data: Library
  private readonly index: string
  private readonly appRestartPath: string
  private readonly restartOriginals = new Map<string, CanvasDoc>()
  private legacyToken?: string

  constructor(private readonly profile: string, initialFolder: string) {
    this.index = join(profile, 'library.json')
    this.appRestartPath = join(profile, 'app-restart.json')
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
    const { projects, canvases: ids, tabs, activeId, autoCompleteDays } =
      manifest as Omit<Library, 'canvases'> & { canvases: string[] }
    if (!Array.isArray(projects) || !projects.every(p =>
      typeof p?.id === 'string' && typeof p.folder === 'string' && isAbsolute(p.folder) &&
      (p.experiment === undefined || validExperiment(p.experiment))) ||
      new Set(projects.map(p => p.id)).size !== projects.length ||
      !Array.isArray(ids) || !ids.every(id => typeof id === 'string' && /^[\w-]+$/.test(id)) ||
      new Set(ids).size !== ids.length || !validTabs(ids, tabs, activeId) || !validAutoCompleteDays(autoCompleteDays)) {
      throw new Error('Invalid project library at ' + this.index)
    }
    let markers: unknown
    try { markers = readOptional(this.appRestartPath) } catch { /* Report a broken marker when claiming it. */ }
    const signed = Array.isArray(markers) ? markers : (markers as { markers?: unknown })?.markers
    const signedIds = new Set(Array.isArray(signed) ? signed.map(marker => marker?.canvasId) : [])
    const originals = new Map<string, CanvasDoc>()
    const migrated = new Set<string>()
    const canvases = ids.map(id => {
      const path = join(this.folder(id), 'canvas.json')
      const doc = readOptional(path) as CanvasDoc | undefined
      if (!doc || doc.id !== id || !projects.some(p => p.id === doc.projectId) ||
        (doc.completed !== undefined && typeof doc.completed !== 'boolean') ||
        !Array.isArray(doc.progress) || !Array.isArray(doc.activity)) throw new Error('Invalid canvas at ' + path)
      checkGraph(doc.graph)
      if (signedIds.has(id)) originals.set(id, structuredClone(doc))
      if (migrateRestarts(doc)) migrated.add(doc.id)
      if ((doc.usageAttempts !== undefined && (!Array.isArray(doc.usageAttempts) ||
          !doc.usageAttempts.every(a => typeof a?.attemptId === 'string' && a.attemptId.trim() && typeof a.nodeId === 'string' &&
            (a.stepIndex === undefined || (Number.isSafeInteger(a.stepIndex) && a.stepIndex >= 0)) &&
            ['running', 'stopped', 'failed', 'completed'].includes(a.status)))) ||
        !validRun(doc)) throw new Error('Invalid checkpoint at ' + path)
      const tasks = new Map((doc.run?.graph ?? doc.graph).nodes.filter(n => !n.additionOf && !n.rejected).map(n => [n.id, n]))
      // An earlier run cannot authorize results or activity for a task currently under review.
      for (const node of doc.graph.nodes) if (node.pending) tasks.delete(node.id)
      if (!doc.activity.every(a => tasks.has(a?.nodeId) && typeof a.id === 'string' && typeof a.text === 'string') ||
        (doc.gitReviews !== undefined && (!Array.isArray(doc.gitReviews) ||
          !doc.gitReviews.every(r => typeof r?.nodeId === 'string' && typeof r.key === 'string'))) ||
        new Set(doc.progress.map(p => p?.nodeId)).size !== doc.progress.length ||
        !doc.progress.every(p => validProgress(p, tasks.get(p?.nodeId), doc.activity))) {
        throw new Error('Invalid checkpoint at ' + path)
      }
      // Older canvases have only a file timestamp. Read it before recovering interrupted runs.
      if (!Number.isFinite(doc.lastInteractedAt)) doc.lastInteractedAt = statSync(path).mtime.getTime()
      return doc
    })
    // Old reference keys can only be verified once every source canvas is loaded.
    for (const doc of canvases) {
      if (migrateSavedInputs(doc, canvases)) migrated.add(doc.id)
      const original = originals.get(doc.id)
      if (original && (Array.isArray(markers) || migrated.has(doc.id))) this.restartOriginals.set(doc.id, original)
    }
    for (const project of projects) checkProjectPins(project, canvases)
    this.data = { projects, canvases, tabs, activeId, ...(autoCompleteDays !== undefined && { autoCompleteDays }) }
    const restored = this.recover(canvases.map(restoredCanvas), true)
    restored.forEach((doc, i) => {
      if (migrated.has(doc.id) || !isDeepStrictEqual(doc, canvases[i])) this.write(doc, canvases[i])
    })
  }

  private recover(restored: CanvasDoc[], verifyCheckpoints = false) {
    // Settle every canvas first. Pruning a referenced result can in turn
    // invalidate its consumers, regardless of their order in the library.
    let removed
    do {
      removed = false
      restored = restored.map(doc => {
        if (doc.run?.status === 'running') return doc
        const next = recoverInputs(doc, doc.graph, this.project(doc.projectId).folder, restored, verifyCheckpoints)
        if (next.progress.length < doc.progress.length) removed = true
        next.activity = activityAfterEdit(doc.graph, doc.activity)
        return next
      })
      // Checkpoint contents need verifying only when first read from disk.
      verifyCheckpoints = false
    } while (removed)
    return restored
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

  private savePins(project: Project, pins: ProjectPin[]) {
    const updated = { ...project, pins }
    checkProjectPins(updated, this.data.canvases)
    const projects = this.data.projects.map(item => item === project ? updated : item)
    this.saveIndex({ ...this.data, projects })
    return pins
  }

  createPin(projectId: unknown, source: PinSource, draft: unknown): ProjectPin[] {
    return this.createPins(projectId, [{ source, draft }])
  }

  createPins(projectId: unknown, entries: { source: PinSource; draft: unknown }[]): ProjectPin[] {
    const project = this.project(projectId)
    const pins = entries.map(({ source, draft }) => {
      if (!validPinSource(source)) throw new Error('Invalid project pin source.')
      if ('canvasId' in source) {
        const canvas = this.canvas(source.canvasId)
        const node = canvas.graph.nodes.find(item => item.id === source.nodeId)
        if (canvas.projectId !== project.id || !node || node.pending || node.rejected || node.additionOf !== undefined) {
          throw new Error('Invalid project pin source.')
        }
      }
      checkPinDraft(draft, source)
      return { ...draft, id: randomUUID(), source: { ...source }, revision: 1 }
    })
    return this.savePins(project, [...(project.pins ?? []), ...pins])
  }

  changePin(projectId: unknown, id: unknown, revision: unknown, draft: unknown): ProjectPin[] {
    const project = this.project(projectId)
    const pins = project.pins ?? []
    const index = pins.findIndex(pin => pin.id === id)
    const pin = pins[index]
    if (!pin || pin.retired || pin.revision !== revision) throw new Error('This pin has changed or was retired.')
    if (draft !== null) checkPinDraft(draft, pin.source)
    const updated = { ...pin, ...(draft ?? { retired: true as const }), revision: revision + 1 }
    return this.savePins(project, pins.with(index, updated))
  }

  workspace(canvasId: string) {
    return this.projectFolder(this.canvas(canvasId).projectId)
  }

  projectFolder(projectId: string) {
    const { folder: path, experiment } = this.project(projectId)
    const folder = directory(path)
    if (relative(path, folder)) throw new Error('The project path has changed. Choose the folder again.')
    if (experiment) verifyWorktree(folder, experiment.checkout)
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
      ...this.data,
      projects: known ? projects : [...projects, project],
      canvases: existing ? canvases : [...canvases, canvas],
      tabs: tabs.includes(canvas.id) ? tabs : [...tabs, canvas.id],
      activeId: canvas.id,
    })
    return { project, canvas }
  }

  newCanvas(projectId: unknown, modelSettings?: ModelSettings) {
    const canvas = createCanvas(this.project(projectId).id)
    Object.assign(canvas.graph.nodes[0], inheritedSelection(modelSettings))
    return this.addCanvas(canvas, canvas.id)
  }

  proposeCanvas(projectId: string, input: unknown) {
    const canvas = createCanvas(this.project(projectId).id, proposedGraph(input))
    return this.addCanvas(canvas, this.data.activeId || canvas.id)
  }

  proposeFollowUp(projectId: string, instruction: unknown, evidence: unknown) {
    const canvas = resultProposal(this.project(projectId).id, instruction, evidence)
    return this.addCanvas(canvas, this.data.activeId || canvas.id)
  }

  addExperiment(folder: string, experiment: Experiment, instruction: string, evidence: ResultEvidence) {
    if (!validExperiment(experiment)) throw new Error('Invalid experiment.')
    const { checkout, origin, projectId } = experiment
    const sourceId = 'canvasId' in origin ? this.canvas(origin.canvasId).projectId : this.project(origin.projectId).id
    if (sourceId !== projectId) throw new Error('Invalid result source.')
    const project = { id: randomUUID(), folder: directory(folder), experiment }
    if (this.data.projects.some(p => !relative(p.folder, project.folder))) {
      throw new Error('This worktree already belongs to a project.')
    }
    verifyWorktree(project.folder, checkout)
    const canvas = resultProposal(project.id, instruction, evidence, checkout.branch)
    this.addCanvas(canvas, canvas.id, [...this.data.projects, project])
    return { project, canvas }
  }

  private addCanvas(canvas: CanvasDoc, activeId: string, projects = this.data.projects) {
    this.write(canvas)
    this.saveIndex({
      ...this.data, projects, canvases: [...this.data.canvases, canvas],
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

  setCanvasCompleted(id: unknown, completed: unknown) {
    if (typeof completed !== 'boolean') throw new Error('Invalid canvas completion state.')
    const canvas = this.canvas(id)
    if (!!canvas.completed === completed) return
    // Restoring a canvas gives it a fresh inactivity period.
    this.write({ ...canvas, completed, ...(!completed && { lastInteractedAt: Date.now() }) }, canvas)
    return canvas
  }

  setAutoCompleteDays(days?: unknown) {
    if (!validAutoCompleteDays(days)) throw new Error('Enter a positive whole number of days.')
    this.saveIndex({ ...this.data, autoCompleteDays: days })
  }

  completeInactiveCanvases(now = new Date()) {
    const { autoCompleteDays, canvases } = this.data
    const ids: string[] = []
    if (autoCompleteDays === undefined) return ids
    for (const canvas of canvases) {
      if (canvas.completed || canvas.run?.status === 'running' || canvas.lastInteractedAt === undefined ||
        canvas.run?.appRestarts?.some(record => record.state !== 'consumed')) continue
      if (interactionDays(new Date(canvas.lastInteractedAt), now) >= autoCompleteDays) {
        try {
          this.write({ ...canvas, completed: true }, canvas)
          ids.push(canvas.id)
        } catch (error) {
          // Keep the rest of the library usable and retry this canvas on the next check.
          console.error(error)
        }
      }
    }
    return ids
  }

  interact(id: unknown) {
    const canvas = this.canvas(id)
    const lastInteractedAt = Date.now()
    // Keep streaming activity transient until the next checkpoint or interruption.
    if (canvas.progress.some(p => p.status === 'running')) canvas.lastInteractedAt = lastInteractedAt
    else this.write({ ...canvas, lastInteractedAt }, canvas)
  }

  nodeGit(id: unknown, nodeId: unknown) {
    const canvas = this.canvas(id)
    const current = () => canvas.graph.nodes.some(node => node.id === nodeId)
    if (typeof nodeId !== 'string' || !current()) throw new Error('Unknown node.')
    return {
      projectId: canvas.projectId,
      current,
      activity: () => canvas.activity.filter(event => event.nodeId === nodeId),
      review(file: GitReviewFile) {
        const key = gitReviewKey(file)
        return canvas.gitReviews?.find(r => r.nodeId === nodeId && r.key === key)?.state
      },
      save: (file: GitReviewFile, state: GitReviewState) => {
        if (!current()) throw new Error('Unknown node.')
        const key = gitReviewKey(file)
        const reviews = canvas.gitReviews?.filter(r => r.nodeId !== nodeId || r.key !== key) ?? []
        this.write({ ...canvas, gitReviews: [...reviews, { nodeId, key, state }] }, canvas)
      },
    }
  }

  saveResultNotes(id: unknown, nodeId: unknown, output: unknown, notes: unknown, attemptId?: unknown) {
    const canvas = this.canvas(id)
    const index = canvas.progress.findIndex(event => event.nodeId === nodeId)
    const event = canvas.progress[index]
    const latest = canvas.usageAttempts?.findLast(attempt => attempt.nodeId === nodeId)
    if (!event || event.status === 'running' || !event.output || event.output !== output ||
      latest?.status === 'running' || latest?.attemptId !== attemptId) {
      throw new Error('This result has changed. Select the passage again.')
    }
    if (!validResultNotes(notes, event.output)) throw new Error('Invalid result annotation.')
    const updated = { ...event }
    if (notes.length) updated.resultNotes = notes
    else delete updated.resultNotes
    this.write({ ...canvas, progress: canvas.progress.with(index, updated) }, canvas)
  }

  setCanvasGroups(id: unknown, groups: unknown) {
    const canvas = this.canvas(id)
    const next = normalizeCanvasGroups(canvas.graph, groups)
    if (isDeepStrictEqual(canvas.groups ?? [], next)) return
    this.write({ ...canvas, groups: next, lastInteractedAt: Date.now() }, canvas)
  }

  edit(id: string, graph: Graph, groups?: unknown) {
    const canvas = this.canvas(id)
    if (isDeepStrictEqual(canvas.graph, graph)) {
      if (groups !== undefined) this.setCanvasGroups(id, groups)
      return
    }
    checkGraph(graph)
    checkProposalEdit(canvas.graph, graph)
    // Keep an explicit edit from looking like a legacy model override on reopen.
    const nodes = graph.nodes.map(node =>
      node.inheritedModelSettings && !isDeepStrictEqual(node.modelSettings, node.inheritedModelSettings)
        ? chooseModel(node, node.modelSettings) : node)
    this.updateGraph(canvas, { ...graph, nodes }, groups)
  }

  private updateGraph(canvas: CanvasDoc, graph: Graph, groups: unknown = canvas.groups) {
    const next = recoverInputs(settled(canvas), graph, this.project(canvas.projectId).folder, this.data.canvases)
    if (groups !== undefined) next.groups = normalizeCanvasGroups(graph, groups)
    const activity = activityAfterEdit(graph, canvas.activity)
    if (canvas.gitReviews) next.gitReviews = canvas.gitReviews.filter(r => graph.nodes.some(node => node.id === r.nodeId))
    this.write({ ...next, activity, lastInteractedAt: Date.now() }, canvas)
  }

  begin(id: string, mode: RunMode, continuingRetry = false) {
    const canvas = this.canvas(id)
    const folder = this.projectFolder(canvas.projectId)
    // A linked canvas can itself rely on a changed input. Recheck just this
    // project's linked chain before the runner reads its live references.
    const linked = new Map([[id, settled(canvas)]])
    for (const doc of linked.values()) {
      for (const node of runOrder(doc.graph)) {
        for (const ref of referenceTargets(node)) {
          if (linked.has(ref.id)) continue
          const source = this.data.canvases.find(c => c.id === ref.id && c.projectId === canvas.projectId)
          if (source && (ref.nodeId === undefined || source.graph.nodes.some(n => n.id === ref.nodeId))) {
            linked.set(source.id, source)
          }
        }
      }
    }
    const [prior, ...sources] = this.recover([...linked.values()])
    for (const doc of sources) {
      const previous = linked.get(doc.id)!
      if (!isDeepStrictEqual(doc, previous)) this.write(doc, previous)
    }
    this.write(beginRun(prior, mode, folder, this.data.canvases, continuingRetry), canvas)
    return prior.progress
  }

  isActive(id: string, dispatchId: string) {
    const { run } = this.canvas(id)
    return run?.dispatchId === dispatchId && run.status === 'running'
  }

  activity(id: string, event: Activity, dispatchId?: string) {
    // Deltas are transient until the next checkpoint. Avoid writing per token.
    const canvas = this.canvas(id)
    if (!accepts(canvas, dispatchId)) return event
    const { activity, progress, run } = canvas
    // Worker IDs already include their attempt and step markers use the attempt
    // itself. Replies, steering and step summaries arrive with bare entry IDs.
    const attempt = run && event.kind !== 'tool' && !event.id.includes(':')
      ? canvas.usageAttempts?.findLast(a => a.nodeId === event.nodeId) : undefined
    const entryId = attempt?.status === 'running' ? attempt.attemptId + ':' + event.id : event.id
    const item = { ...event, id: run ? run.dispatchId + ':' + entryId : entryId }
    const index = activity.findLastIndex(a => a.nodeId === item.nodeId && a.id === item.id)
    if (index < 0) activity.push(item)
    else activity[index] = item
    // Confirmed user guidance must survive a close before this step returns.
    if (index < 0 && item.kind === 'steer' && !item.sender) {
      const running = progress.find(p => p.nodeId === item.nodeId && p.status === 'running')
      if (running?.handoff) {
        const developerSteering = [...(running.handoff.developerSteering ?? []), item.text]
        this.checkpoint(id, { ...running, handoff: { ...running.handoff, developerSteering } }, dispatchId)
      }
    }
    return item
  }

  usage(id: string, event: UsageAttempt, dispatchId?: string) {
    const canvas = this.canvas(id)
    if (!accepts(canvas, dispatchId, event.nodeId, event)) return
    if (event.status === 'completed') requireResolvedDecisions(canvas, event.nodeId)
    const run = advanceRun(canvas, this.data.canvases, event.nodeId, undefined, event)
    this.write({ ...canvas, run, usageAttempts: updateUsage(canvas.usageAttempts, event) }, canvas)
  }

  checkpoint(id: string, event: Progress, dispatchId?: string, usage?: UsageAttempt) {
    const canvas = this.canvas(id)
    if (!accepts(canvas, dispatchId, event.nodeId, usage)) return
    // A superseded attempt cannot finish its replacement or cancel its restart.
    if (usage) {
      const ids = canvas.run?.nodes.find(node => node.nodeId === event.nodeId)?.attemptIds
      if (ids?.at(-1) !== usage.attemptId && ids?.includes(usage.attemptId)) return
    }
    if (event.status === 'completed' || usage?.status === 'completed') requireResolvedDecisions(canvas, event.nodeId)
    const graph = event.additions?.length ? withAdditions(canvas.graph, event.nodeId, event.additions) : canvas.graph
    const changed = graph !== canvas.graph
    const progress = [...canvas.progress.filter(p => p.nodeId !== event.nodeId), event]
    const run = advanceRun(canvas, this.data.canvases, event.nodeId, event, usage)
    this.write({
      ...canvas, graph, progress, run,
      ...(usage && { usageAttempts: updateUsage(canvas.usageAttempts, usage) }),
    }, canvas)
    return changed ? graph : undefined
  }

  publishBuildDecisions(id: string, dispatchId: string, decisions: BuildDecision[]) {
    const canvas = this.canvas(id)
    const { run } = canvas
    // Unlike worker progress, decisions may target children still waiting for producers.
    if (!run || !accepts(canvas, dispatchId) || isDeepStrictEqual(run.buildDecisions, decisions)) return
    if (!validBuildDecisions(run, decisions)) throw new Error('Invalid build decision.')
    const updated = { ...run, buildDecisions: structuredClone(decisions) }
    this.write({ ...canvas, run: updated }, canvas)
    return updated
  }

  // The verified child receives the key over IPC. Bind it to this exact
  // checkpoint, project pins and the inputs of tasks still to dispatch.
  private restartDigest(token: string, doc: CanvasDoc, canvases: CanvasDoc[]) {
    const references = runOrder(doc.graph).map(node => referenceKey(node, doc, canvases, 'full'))
    return createHmac('sha256', token).update(JSON.stringify([this.project(doc.projectId), doc, references])).digest('hex')
  }

  private matchesRestart(token: string, doc: CanvasDoc, marker: RestartMarker, legacy = false) {
    // Older desktops signed the original canvas, including saved rules.
    // Verify that exact document and allow only the applicable migrations.
    const original = this.restartOriginals.get(doc.id)
    if (this.restartDigest(token, original ?? doc, this.data.canvases) !== marker.digest) return false
    if (!original) return !legacy
    const expected = structuredClone(original)
    if (legacy) migrateRestarts(expected)
    migrateSavedInputs(expected, this.data.canvases)
    return isDeepStrictEqual(expected, doc)
  }

  // The bridge can upgrade only a valid 0.1.28 marker for an explicitly
  // checked task. Validate its original digest before binding the new build.
  legacyAppRestart(token: string): boolean {
    const markers = readOptional(this.appRestartPath)
    if (!token || !Array.isArray(markers) || !markers.length || markers.length !== this.restartOriginals.size) return false
    const verified = markers.every(marker => {
      const doc = this.data.canvases.find(c => c.id === marker?.canvasId)
      return doc && this.matchesRestart(token, doc, marker, true) && canRelaunchApp(doc, 'consumed')
    })
    if (!verified || new Set(markers.map(marker => marker.canvasId)).size !== this.restartOriginals.size) return false
    // A stray legacy marker must never renew a previously consumed request.
    // Only a matching token and the exact original checkpoint can authorize
    // replacing those receipts with pending ones.
    for (const id of this.restartOriginals.keys()) {
      this.workspace(id)
      const doc = this.canvas(id)
      const run = doc.run!
      const appRestarts = run.appRestarts!.map(record => record.dispatchId === run.dispatchId
        ? { ...record, state: 'pending' as const } : record)
      this.write({ ...doc, run: { ...run, appRestarts } }, doc)
    }
    this.legacyToken = token
    return true
  }

  bindLegacyAppRestart(token: string, build: DesktopBuild) {
    if (this.legacyToken !== token || !this.restartOriginals.size) return false
    const targets = [...this.restartOriginals.keys()].map(id => this.canvas(id))
    if (!targets.every(doc => canRelaunchApp(doc))) return false
    this.bindAppRestart(token, build, targets)
    this.restartOriginals.clear()
    this.legacyToken = undefined
    return true
  }

  private bindAppRestart(token: string, build: DesktopBuild, targets: CanvasDoc[]) {
    const markers = targets.map(doc => ({ canvasId: doc.id, digest: this.restartDigest(token, doc, this.data.canvases) }))
    saveJson(this.appRestartPath, { markers, desktop: desktopProof(token, build, markers) })
  }

  prepareAppRestart(requests: AppRestartRequest[], build: DesktopBuild) {
    if (existsSync(this.appRestartPath)) return
    const targets = new Map<string, CanvasDoc>()
    for (const { canvasId } of requests) {
      const doc = this.data.canvases.find(c => c.id === canvasId)
      if (!doc?.run || doc.usageAttempts?.some(a => a.status === 'running')) return
      const expected = pendingAppRestarts(doc.run)
      if (!expected.length || expected.length !== requests.filter(r => r.canvasId === canvasId).length ||
        !expected.every(r => requests.some(request => isDeepStrictEqual(r, request)))) return
      this.workspace(canvasId)
      targets.set(canvasId, settled(doc))
    }
    // A Quick Chat request has no graph targets. Other running canvases must
    // have drained before publishing either kind of restart.
    if (this.data.canvases.some(c => c.run?.status === 'running' && !targets.has(c.id))) return
    const canvases = this.recover(this.data.canvases.map(doc => targets.get(doc.id) ?? doc), true)
    for (const [canvasId, doc] of targets) {
      if (!isDeepStrictEqual(doc, canvases.find(c => c.id === canvasId)) || !canRelaunchApp(doc)) return
    }
    // Publish permission last. No request is consumed by building or launching.
    for (const doc of targets.values()) this.write(doc, this.canvas(doc.id))
    const token = randomUUID()
    this.bindAppRestart(token, build, [...targets.values()])
    return token
  }

  discardAppRestart() {
    rmSync(this.appRestartPath, { force: true })
  }

  cancelAppRestart() {
    this.discardAppRestart()
    for (const { id, run } of this.data.canvases) if (run) this.failAppRestart(id, run.dispatchId)
  }

  failAppRestart(id: string, dispatchId: string) {
    const canvas = this.canvas(id)
    if (canvas.run?.dispatchId !== dispatchId || !pendingAppRestarts(canvas.run).length) return
    const doc = settled(canvas)
    const run = doc.run!
    const appRestarts = run.appRestarts!.map(record => record.state === 'pending'
      ? { ...record, state: 'failed' as const } : record)
    const updated = { ...run, appRestarts }
    this.write({ ...doc, run: updated }, canvas)
    return updated
  }

  takeAppRestart(token?: string, build?: DesktopBuild, report?: (message: string) => void): CanvasDoc[] {
    const { canvases, tabs, activeId } = this.data
    const ready: CanvasDoc[] = []
    const opened = new Set<string>()
    // A signed 0.1.28 restart that bypassed the bridge has no verified
    // replacement. Only downgrade receipts that this token can authenticate.
    if (token && this.restartOriginals.size) this.legacyAppRestart(token)
    const pending = canvases.filter(doc => doc.run && pendingAppRestarts(doc.run).length)
    const saved = existsSync(this.appRestartPath)
    if (!saved && !pending.length && !token) return []
    let failed = false
    try {
      const envelope = readOptional(this.appRestartPath) as { desktop: string; markers: RestartMarker[] } | undefined
      // Retire the permission before dispatch, including on an ordinary launch.
      this.discardAppRestart()
      if (!token || !build || !Array.isArray(envelope?.markers) ||
          envelope.desktop !== desktopProof(token, build, envelope.markers)) {
        failed = true
      } else {
        for (const marker of envelope.markers) {
          const doc = pending.find(c => c.id === marker.canvasId)
          if (!doc || opened.has(doc.id) || !this.matchesRestart(token, doc, marker) || !canRelaunchApp(doc)) {
            failed = true
            continue
          }
          try {
            this.workspace(doc.id)
            const run = doc.run!
            const appRestarts = run.appRestarts!.map(record => record.state === 'pending'
              ? { ...record, state: 'consumed' as const } : record)
            this.write({ ...doc, run: { ...run, appRestarts } }, doc)
            opened.add(doc.id)
            if (canContinueAppRestart(doc)) ready.push(doc)
          } catch (error) {
            failed = true
            console.error(error)
          }
        }
      }
    } catch (error) {
      failed = true
      console.error(error)
      this.discardAppRestart()
    }
    this.restartOriginals.clear()
    for (const doc of pending) {
      if (opened.has(doc.id)) continue
      this.failAppRestart(doc.id, doc.run!.dispatchId)
      failed = true
    }
    if (opened.size) {
      const [first] = opened
      this.setTabs([...new Set([...tabs, ...opened])], opened.has(activeId) ? activeId : first)
    }
    if (failed) report?.('Graphit could not confirm the expected desktop build and checkpoint. ' +
      (pending.length ? 'Choose Resume to retry the restart.' : 'Automatic resume was cancelled.'))
    return ready
  }

  pendingDecision(id: string, dispatchId: string, decision: PendingDecision) {
    const canvas = this.canvas(id)
    const { run } = canvas
    if (!run || !accepts(canvas, dispatchId, decision.nodeId) || !validDecision(decision)) return
    const { id: requestId, nodeId, attemptId, kind } = decision
    if (!canvas.usageAttempts?.some(a => a.attemptId === attemptId && a.nodeId === nodeId && a.status === 'running') ||
      run.pendingDecisions.some(d => d.id === requestId)) return
    const pendingDecisions = [...run.pendingDecisions, { id: requestId, nodeId, attemptId, kind }]
    this.write({ ...canvas, run: { ...run, pendingDecisions } }, canvas)
  }

  resolveDecision(id: string, dispatchId: string, decisionId: number) {
    const canvas = this.canvas(id)
    const { run } = canvas
    if (!run || !accepts(canvas, dispatchId)) return
    const pendingDecisions = run.pendingDecisions.filter(d => d.id !== decisionId)
    if (pendingDecisions.length !== run.pendingDecisions.length) {
      this.write({ ...canvas, run: { ...run, pendingDecisions } }, canvas)
    }
  }

  stop(id: string, dispatchId?: string) {
    const canvas = this.canvas(id)
    if (accepts(canvas, dispatchId)) this.write(settled(canvas, true), canvas)
    else if (canvas.run && canvas.run.dispatchId === dispatchId && pendingAppRestarts(canvas.run).length) {
      // The launcher is waiting for the replacement process to verify itself.
      this.write({ ...canvas, run: settleRun(canvas.run, true) }, canvas)
    }
  }

  interrupt(id: string, dispatchId?: string) {
    const canvas = this.canvas(id)
    if (!accepts(canvas, dispatchId)) return
    const next = settled(canvas)
    if (next !== canvas) this.write(next, canvas)
  }
}
