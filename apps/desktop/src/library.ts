import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { withAdditions } from './additions'
import type { BuildDecision } from './build-needs'
import { steeringText } from './codex-activity'
import { commitId, verifyWorktree } from './git-worktree'
import { checkGraph, loadGraph, migrateSavedGraph, saveJson, withSnapshot } from './graph-store'
import type { GitReviewState } from './git-review'
import { gitReviewKey, type GitReviewFile } from './git-types'
import { validateHandoff } from './handoff'
import { interactionDays } from './interaction-time'
import { LibraryIndex, validAutoCompleteDays, validExperiment } from './library-index'
import { chooseModel, newCanvasSelection, withModelPreferences, withoutProviderPreferences } from './model-preferences'
import { referenceTargets } from './node-context'
import { activityAfterEdit, afterAgentModelChange, interruptProgress, runOrder, sameModelSettings, settledActivity } from './plan'
import { checkPinDraft, checkProjectPins, validNodePinSource, type NodePinSource, type ProjectPin } from './project-pins'
import { checkProposalEdit, proposedGraph, reviewedGraph } from './proposals'
import { validResultEvidence, validResultNotes, type ResultEvidence } from './result-evidence'
import { migrateReferenceKeys } from './run-references'
import {
  advanceRun, beginRun, recoverInputs, settleRun, validBuildDecisions, validDecision, validRun,
  type PendingDecision,
} from './run-state'
import {
  interruptedUsage, normalizeCanvasGroups, updateUsage, validModelPreferenceScope,
  validModelSettings, type Activity, type CanvasDoc, type Experiment, type Graph, type Library,
  type ModelPreferences, type ModelPreferenceScope, type ModelSettings, type OpenedProject, type Progress, type Project,
  type RunMode, type Step, type Timing, type UsageAttempt,
} from './shared'

type CanvasSelection = Pick<Graph, 'modelSettings'>
type CheckCanvasSelection = (sourceFolder: string, destinationFolder: string, settings: ModelSettings) => Promise<boolean>
export type ProjectAccess = (projectId: string) => boolean

type LaunchReceipt = { key: string; mode: RunMode; runId: string; dispatchId: string }

function validLaunches(launches: LaunchReceipt[]) {
  return Array.isArray(launches) && launches.every(item =>
    typeof item?.key === 'string' && /^[a-f0-9]{64}$/.test(item.key) &&
    typeof item.runId === 'string' && !!item.runId && typeof item.dispatchId === 'string' && !!item.dispatchId &&
    (item.mode === 'run' || item.mode === 'resume' || (typeof item.mode?.retry === 'string' && !!item.mode.retry.trim()))) &&
    new Set(launches.map(item => item.key)).size === launches.length
}

function requireProjectAccess(project: Project, includeProject?: ProjectAccess) {
  if (includeProject && includeProject(project.id) !== true) throw new Error('Project unavailable.')
}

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

function checkedFolder({ folder: path, experiment }: Project) {
  if (!path) throw new Error('Choose a folder for this recovered project.')
  const folder = directory(path)
  if (relative(path, folder)) throw new Error('The project path has changed. Choose the folder again.')
  if (experiment) verifyWorktree(folder, experiment.checkout)
  return folder
}

function initialGraph(empty: boolean): Graph {
  if (typeof empty !== 'boolean') throw new Error('Invalid empty canvas option.')
  if (empty) return { title: '', nodes: [], edges: [] }
  const startId = randomUUID()
  return {
    title: '', startId, edges: [],
    nodes: [{ id: startId, title: '', instruction: '', x: 0, y: 0 }],
  }
}

function createCanvas(projectId: string, graph: Graph): CanvasDoc {
  return { id: randomUUID(), projectId, lastInteractedAt: Date.now(), progress: [], activity: [], graph }
}

function resultProposal(projectId: string, instruction: unknown, evidence: unknown, branch?: string) {
  if (!validResultEvidence(evidence)) throw new Error('Invalid result evidence.')
  const title = branch ?? (evidence.failed ? 'Follow up on failed check' : 'Follow-up')
  const graph = proposedGraph({ title, nodes: [{ id: 'follow-up', title, instruction }], edges: [] }, 'developer')
  // Only developer actions can attach evidence. Agent proposals still use the closed schema.
  graph.nodes[0].resultEvidence = evidence
  return createCanvas(projectId, graph)
}

function validTabs(ids: string[], tabs: unknown, activeId: unknown) {
  return Array.isArray(tabs) && new Set(tabs).size === tabs.length &&
    [...tabs].every(id => ids.includes(id)) && (tabs.length ? tabs.includes(activeId) : activeId === '')
}

// A disconnected project can still validate its original results against the saved run.
// Only projectFolder() can supply a working directory for a new run or a resume.
function checkpointContext(project: Project, { run }: CanvasDoc) {
  if (project.folder || !run) return project
  return { folder: run.folder, modelPreferences: { agentNode: run.agentNodeSettings ?? undefined } }
}

function withPreference(data: Library, project: Project, scope: ModelPreferenceScope, settings?: ModelSettings, canvasEdit = false) {
  const preferences = { ...project.modelPreferences }
  if (settings === undefined) delete preferences[scope]
  else preferences[scope] = settings
  let { lastCanvasProjectId } = data
  if (scope === 'lastCanvas') {
    if (settings) lastCanvasProjectId = project.id
    // Reset on a canvas also supersedes the choice it inherited from a different project.
    else if (canvasEdit || lastCanvasProjectId === project.id) lastCanvasProjectId = undefined
  }
  if (lastCanvasProjectId === data.lastCanvasProjectId && isDeepStrictEqual(preferences, project.modelPreferences ?? {})) return data
  const projects = data.projects.map(item => item === project ? withModelPreferences(item, preferences) : item)
  return { ...data, projects, lastCanvasProjectId }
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
    item.nodeId === event.nodeId && item.kind === 'steer' && !item.sender && steeringText(item) === text)) ?? true
}

// An explicit finish has a single observed end for any work still open.
// Reopening an interrupted save cannot establish when the worker stopped.
function settled(canvas: CanvasDoc, stop = false, endedAt?: number): CanvasDoc {
  const activity = settledActivity(canvas.activity, endedAt)
  if (canvas.run?.status !== 'running' && !canvas.progress.some(p => p.status === 'running') &&
    activity === canvas.activity && !canvas.usageAttempts?.some(a => a.status === 'running')) {
    return canvas
  }
  let graph = canvas.graph
  const progress = canvas.progress.map(event => {
    const next = interruptProgress(event, endedAt)
    // Stop replaces the runner's final result. Reopening must never add cards.
    if (stop && event.status === 'running' && event.handoff && next.additions?.length) {
      graph = withAdditions(graph, event.nodeId, next.additions)
    }
    return next
  })
  return {
    ...canvas, graph, progress, activity,
    ...(canvas.run?.status === 'running' && { run: settleRun(canvas.run, stop, endedAt) }),
    ...(canvas.usageAttempts && { usageAttempts: interruptedUsage(canvas.usageAttempts, endedAt) }),
  }
}

function checkpointActivity(activity: Activity[], progress?: Progress, usage?: UsageAttempt) {
  if (progress && progress.status !== 'running') {
    return settledActivity(activity, progress.endedAt ?? usage?.endedAt, item => item.nodeId === progress.nodeId)
  }
  if (usage && usage.status !== 'running') {
    return settledActivity(activity, usage.endedAt, item => item.nodeId === usage.nodeId && item.attemptId === usage.attemptId)
  }
  return activity
}

function migrateSavedInputs(doc: CanvasDoc, canvases: CanvasDoc[], unavailable: ReadonlySet<string>) {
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
    if (migrateReferenceKeys(doc, canvases, unavailable)) changed = true
    if (migrateSavedGraph(run.graph)) changed = true
    // Retire old launch requests without editing the tasks or their checkpoints.
    if ('appRestarts' in run) {
      delete run.appRestarts
      changed = true
    }
    for (const node of run.nodes) {
      if ('restartSteering' in node) {
        delete node.restartSteering
        changed = true
      }
    }
    if ('preferences' in run) {
      delete run.preferences
      changed = true
    }
  }
  return changed
}

// Optional metadata must not hide an otherwise usable canvas or supply a
// synthetic duration for an older result.
function savedTiming<T extends Timing>(entry: T): T {
  const { startedAt, endedAt } = entry
  if ((startedAt === undefined || (Number.isSafeInteger(startedAt) && startedAt >= 0)) &&
    (endedAt === undefined || (Number.isSafeInteger(endedAt) && endedAt >= (startedAt ?? 0)))) return entry
  const copy = { ...entry }
  delete copy.startedAt
  delete copy.endedAt
  return copy
}

function savedActivity(item: Activity) {
  const entry = savedTiming(item)
  const { subagent, attemptId } = entry
  const invalidAttempt = attemptId !== undefined && (typeof attemptId !== 'string' || !attemptId.trim())
  if (!invalidAttempt && subagent === undefined) return entry
  if (!invalidAttempt && typeof subagent?.id === 'string' && subagent.id.trim() &&
    typeof subagent.name === 'string' && subagent.name.trim() &&
    ['running', 'waiting', 'blocked', 'completed', 'failed', 'stopped'].includes(subagent.state) &&
    (subagent.lifecycle === undefined || subagent.lifecycle === true) &&
    (subagent.streaming === undefined || typeof subagent.streaming === 'boolean') &&
    Object.keys(subagent).every(key => ['id', 'name', 'state', 'lifecycle', 'streaming'].includes(key))) return entry
  const copy = { ...entry }
  delete copy.subagent
  if (invalidAttempt) delete copy.attemptId
  return copy
}

function restoredCanvas(doc: CanvasDoc) {
  const restored = {
    ...doc, activity: doc.activity.map(savedActivity), progress: doc.progress.map(savedTiming),
    ...(doc.run && { run: savedTiming(doc.run) }),
  }
  if (!doc.usageAttempts) return settled(restored)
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
  return settled({ ...restored, usageAttempts: [...attempts.values()].map(savedTiming) })
}

function loadCanvas(path: string, id: string) {
  const doc = readOptional(path) as (CanvasDoc & { launches?: LaunchReceipt[] }) | undefined
  if (!doc || doc.id !== id || typeof doc.projectId !== 'string' || !doc.projectId.trim() ||
    (doc.completed !== undefined && typeof doc.completed !== 'boolean') ||
    !Array.isArray(doc.progress) || !Array.isArray(doc.activity)) throw new Error('Invalid canvas at ' + path)
  checkGraph(doc.graph)
  const { launches } = doc
  if (launches !== undefined) {
    if (!validLaunches(launches)) throw new Error('Invalid launch history at ' + path)
    delete doc.launches
  }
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
  return { doc, restored: restoredCanvas(doc), launches }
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
  private readonly index: LibraryIndex
  private readonly indexedIds: string[] = []
  private readonly unavailable = new Set<string>()
  // A legacy desktop draft can initialize a newly created canvas once.
  // Restored graphs and frames always require their original edit base.
  private readonly fresh = new WeakSet<CanvasDoc>()
  // Persist alongside the dispatch, but keep request history out of the
  // canvas snapshots shared with the editor and workers.
  private readonly launches = new Map<string, LaunchReceipt[]>()

  constructor(
    private readonly profile: string, private readonly checkSelection?: CheckCanvasSelection,
    private readonly onCheckpointsChanged?: (canvas: CanvasDoc) => void,
  ) {
    this.index = new LibraryIndex(profile)
    const library = this.index.open(loadCanvas)
    if (!library) {
      this.data = { projects: [], canvases: [], tabs: [], activeId: '' }
      const legacy = readOptional(join(profile, 'workspace.json')) as { workspace: string } | undefined
      if (legacy !== undefined && (typeof legacy?.workspace !== 'string' || !isAbsolute(legacy.workspace))) {
        throw new Error('Invalid saved workspace folder.')
      }
      const graph = loadGraph(profile)
      mkdirSync(profile, { recursive: true })
      if (legacy || graph) {
        // A graph saved without a workspace has no authorization to run in an existing folder.
        const folder = legacy?.workspace ?? directory(mkdtempSync(join(profile, 'imported-workspace-')))
        const project = { id: randomUUID(), folder }
        this.data.projects.push(project)
        if (graph) {
          const canvas = createCanvas(project.id, graph)
          canvas.lastInteractedAt = statSync(join(profile, 'graph.json')).mtime.getTime()
          this.write(canvas)
          this.data.canvases.push(canvas)
          this.data.tabs.push(canvas.id)
          this.data.activeId = canvas.id
        }
      }
      this.saveIndex(this.data)
      return
    }
    const { projects, canvases: ids, tabs, activeId, autoCompleteDays, lastCanvasProjectId } = library.index
    this.indexedIds = ids
    const canvases: CanvasDoc[] = []
    const restored: CanvasDoc[] = []
    for (const id of ids) {
      const saved = library.documents.get(id)
      if (!saved) {
        this.unavailable.add(id)
        continue
      }
      canvases.push(saved.doc)
      restored.push(saved.restored)
      if (saved.launches) this.launches.set(id, saved.launches)
    }
    const pinnedTabs = library.index.pinnedTabs?.filter(id => !this.unavailable.has(id))
    const open = tabs.filter(id => !this.unavailable.has(id))
    const active = this.unavailable.has(activeId)
      ? tabs.slice(tabs.indexOf(activeId) + 1).find(id => !this.unavailable.has(id)) ?? open.at(-1) ?? ''
      : activeId
    this.data = {
      projects, canvases, tabs: open, activeId: active, ...(pinnedTabs?.length && { pinnedTabs }),
      ...(autoCompleteDays !== undefined && { autoCompleteDays }),
      ...(lastCanvasProjectId !== undefined && { lastCanvasProjectId }),
    }
    // Check old reference keys only against sources that passed restoration.
    const migrated = new Set<string>()
    for (const doc of restored) {
      if (migrateSavedInputs(doc, restored, this.unavailable)) migrated.add(doc.id)
    }
    this.recover(restored, true).forEach((doc, i) => {
      if (migrated.has(doc.id) || !isDeepStrictEqual(doc, canvases[i])) this.write(doc, canvases[i])
    })
  }

  private recover(restored: CanvasDoc[], verifyCheckpoints = false) {
    // Settle every canvas first. Pruning a referenced result can in turn
    // invalidate its consumers, regardless of their order in the library.
    const initial = restored
    let removed
    do {
      removed = false
      restored = restored.map(doc => {
        if (doc.run?.status === 'running') return doc
        const { folder, modelPreferences } = checkpointContext(this.project(doc.projectId), doc)
        const next = recoverInputs(doc, doc.graph, folder, restored, verifyCheckpoints, modelPreferences,
          this.unavailable, initial)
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
    const canvases = data.canvases.map(c => c.id)
    // Failed loads are absent from the editor. Reinsert their IDs in manifest order.
    for (const id of this.unavailable) canvases.splice(this.indexedIds.indexOf(id), 0, id)
    this.index.save({ ...data, canvases })
    Object.assign(this.data, data)
    if (!data.pinnedTabs) delete this.data.pinnedTabs
    if (data.lastCanvasProjectId === undefined) delete this.data.lastCanvasProjectId
  }

  private write(doc: CanvasDoc, previous?: CanvasDoc, index = this.data, launch?: LaunchReceipt) {
    if (this.unavailable.has(doc.id)) throw new Error('Canvas unavailable.')
    const folder = this.folder(doc.id)
    const path = join(folder, 'canvas.json')
    const prior = this.launches.get(doc.id)
    const launches = launch ? [...(prior ?? []), launch] : prior
    const commit = () => {
      saveJson(path, launches ? { ...doc, launches } : doc)
      if (previous && index !== this.data) {
        // A failed preference write must leave this edit retryable, including its snapshot.
        try { this.saveIndex(index) } catch (error) {
          saveJson(path, prior ? { ...previous, launches: prior } : previous)
          throw error
        }
      }
    }
    if (!previous) mkdirSync(folder, { recursive: true })
    if (previous && doc.graph !== previous.graph) withSnapshot(folder, previous.graph, commit)
    else commit()
    if (launches) this.launches.set(doc.id, launches)
    if (previous) {
      if (doc.graph !== previous.graph || doc.groups !== previous.groups) this.fresh.delete(previous)
      Object.assign(previous, doc)
    }
  }

  isFresh(canvas: CanvasDoc) {
    return this.fresh.has(canvas)
  }

  // Rechecking inputs can retire results on another canvas before the
  // requested launch passes readiness. Publish each committed change.
  private writeRecovered(doc: CanvasDoc, previous: CanvasDoc, index = this.data) {
    const changed = doc.progress.length !== previous.progress.length || !isDeepStrictEqual(doc.run, previous.run)
    this.write(doc, previous, index)
    if (changed) this.onCheckpointsChanged?.(previous)
  }

  canvas(id: unknown) {
    if (typeof id === 'string' && this.unavailable.has(id)) throw new Error('Canvas unavailable.')
    const canvas = this.data.canvases.find(item => item.id === id)
    if (!canvas) throw new Error('Unknown canvas.')
    return canvas
  }

  project(id: unknown) {
    const project = this.data.projects.find(item => item.id === id)
    if (!project) throw new Error('Unknown project.')
    return project
  }

  private updateAgentModels(previous: Project) {
    const before = previous.modelPreferences?.agentNode
    const after = this.project(previous.id).modelPreferences?.agentNode
    if (sameModelSettings(before, after)) return
    for (const doc of this.data.canvases) {
      if (doc.projectId !== previous.id || doc.run?.status === 'running') continue
      const next = afterAgentModelChange(doc, before, after)
      if (next !== doc) this.writeRecovered(next, doc)
    }
  }

  setModelPreference(projectId: unknown, scope: unknown, settings?: unknown): ModelPreferences {
    const project = this.project(projectId)
    if (!validModelPreferenceScope(scope) || !validModelSettings(settings)) throw new Error('Invalid model preference.')
    // Listing a provider's models does not commit a new default.
    if (!settings?.provider || settings.model) {
      const next = withPreference(this.data, project, scope, settings)
      if (next !== this.data) {
        this.saveIndex(next)
        if (scope === 'agentNode') this.updateAgentModels(project)
      }
    }
    return structuredClone(this.project(projectId).modelPreferences ?? {})
  }

  forgetProviderModelPreferences(providerId: string) {
    if (typeof providerId !== 'string' || !providerId.trim()) throw new Error('Invalid provider.')
    const previous = this.data.projects
    const projects = previous.map(project => withoutProviderPreferences(project, providerId))
    if (projects.some((project, i) => project !== previous[i])) {
      const source = projects.find(project => project.id === this.data.lastCanvasProjectId)
      this.saveIndex({ ...this.data, projects, lastCanvasProjectId: source?.modelPreferences?.lastCanvas && source.id })
      for (const project of previous) this.updateAgentModels(project)
    }
  }

  private savePins(project: Project, pins: ProjectPin[]) {
    const updated = { ...project, pins }
    checkProjectPins(updated, this.data.canvases, this.unavailable)
    const projects = this.data.projects.map(item => item === project ? updated : item)
    this.saveIndex({ ...this.data, projects })
    return pins
  }

  createPin(projectId: unknown, source: NodePinSource, draft: unknown): ProjectPin[] {
    return this.createPins(projectId, [{ source, draft }])
  }

  createPins(projectId: unknown, entries: { source: NodePinSource; draft: unknown }[]): ProjectPin[] {
    const project = this.project(projectId)
    const pins = entries.map(({ source, draft }) => {
      if (!validNodePinSource(source)) throw new Error('Invalid project pin source.')
      const canvas = this.canvas(source.canvasId)
      const node = canvas.graph.nodes.find(item => item.id === source.nodeId)
      if (canvas.projectId !== project.id || !node || node.pending || node.rejected || node.additionOf !== undefined) {
        throw new Error('Invalid project pin source.')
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
    return checkedFolder(this.project(projectId))
  }

  // Check the latest choice first, then the destination's own choice. Commit
  // synchronously after checking so a Reset or deletion cannot race the save.
  private async withCanvasSelection<T>(
    destination: Project, create: (selection: CanvasSelection) => T, includeProject?: ProjectAccess,
  ): Promise<T> {
    if (!this.checkSelection) return create(newCanvasSelection(destination.modelPreferences))
    const { lastCanvasProjectId } = this.data
    for (const id of new Set([lastCanvasProjectId, destination.id])) {
      const source = this.data.projects.find(p => p.id === id)
      // A scoped client cannot inherit a choice from an inaccessible project.
      if (!source || (includeProject && includeProject(source.id) !== true)) continue
      const { modelSettings } = newCanvasSelection(source.modelPreferences)
      if (!modelSettings) continue
      let available = false
      try {
        const from = checkedFolder(source)
        const to = source === destination ? from : checkedFolder(destination)
        available = await this.checkSelection(from, to, { ...modelSettings }) &&
          from === checkedFolder(source) && (source === destination || to === checkedFolder(destination))
      } catch { /* A missing folder or unavailable provider cannot supply a new selection. */ }
      if (lastCanvasProjectId !== this.data.lastCanvasProjectId ||
        !sameModelSettings(modelSettings, this.project(source.id).modelPreferences?.lastCanvas)) break
      if (available && (!includeProject || includeProject(source.id) === true)) return create({ modelSettings })
    }
    return create({})
  }

  openProject(path: string, includeProject?: ProjectAccess, recoverProjectId?: string): OpenedProject {
    const folder = directory(path)
    // An apparently local alias may resolve to a network share.
    if (includeProject && /^[\\/]{2}/.test(folder)) throw new Error('Project unavailable.')
    const { activeId, tabs, canvases, projects } = this.data
    const known = projects.find(p => p.folder && !relative(p.folder, folder))
    const recovered = recoverProjectId === undefined ? undefined : this.project(recoverProjectId)
    const project = recovered ? { ...recovered, folder } : known ?? { id: randomUUID(), folder }
    requireProjectAccess(project, includeProject)
    if (recovered) {
      if (recovered.folder || known) throw new Error('This project or folder is already connected.')
      if (canvases.some(c => c.projectId === recovered.id && c.run && relative(c.run.folder, folder))) {
        throw new Error('Choose the original folder for this recovered project.')
      }
    }
    const canvas = [activeId, ...tabs].map(id => canvases.find(c => c.id === id))
      .find(c => c?.projectId === project.id) ?? canvases.find(c => c.projectId === project.id)
    if (!canvas) {
      if (recovered) throw new Error('No recovered canvas is available for this project.')
      checkedFolder(project)
      if (!known) this.saveIndex({ ...this.data, projects: [...projects, project] })
      return { project, canvas: null }
    }
    if (!recovered) this.interact(canvas.id)
    this.saveIndex({
      ...this.data,
      projects: recovered ? projects.map(p => p === recovered ? project : p) : projects,
      tabs: tabs.includes(canvas.id) ? tabs : [...tabs, canvas.id],
      activeId: canvas.id,
    })
    return { project, canvas }
  }

  newCanvas(projectId: unknown, modelSettings?: ModelSettings, empty = false) {
    const project = this.project(projectId)
    const canvas = createCanvas(project.id, initialGraph(empty))
    if (modelSettings === undefined) return this.addCanvas(canvas, canvas.id)
    const selection = newCanvasSelection({ lastCanvas: modelSettings })
    const data = withPreference(this.data, project, 'lastCanvas', selection.modelSettings)
    return this.addCanvas(canvas, canvas.id, selection, data)
  }

  async newCanvasForProject(projectId: unknown, modelSettings?: ModelSettings, includeProject?: ProjectAccess, empty = false) {
    const project = this.project(projectId)
    requireProjectAccess(project, includeProject)
    if (modelSettings !== undefined) return this.newCanvas(project.id, modelSettings, empty)
    return this.withCanvasSelection(project, selection => {
      requireProjectAccess(project, includeProject)
      const canvas = createCanvas(project.id, initialGraph(empty))
      return this.addCanvas(canvas, canvas.id, selection)
    }, includeProject)
  }

  proposeCanvas(projectId: string, input: unknown) {
    return this.addProposal(createCanvas(this.project(projectId).id, proposedGraph(input)))
  }

  async proposeCanvasWithSelection(projectId: string, input: unknown, includeProject?: ProjectAccess) {
    return this.proposeWithSelection(createCanvas(this.project(projectId).id, proposedGraph(input)), includeProject)
  }

  proposeFollowUp(projectId: string, instruction: unknown, evidence: unknown) {
    return this.addProposal(resultProposal(this.project(projectId).id, instruction, evidence))
  }

  async proposeFollowUpWithSelection(projectId: string, instruction: unknown, evidence: unknown, includeProject?: ProjectAccess) {
    return this.proposeWithSelection(resultProposal(this.project(projectId).id, instruction, evidence), includeProject)
  }

  private proposeWithSelection(canvas: CanvasDoc, includeProject?: ProjectAccess) {
    const project = this.project(canvas.projectId)
    requireProjectAccess(project, includeProject)
    return this.withCanvasSelection(project, selection => {
      requireProjectAccess(project, includeProject)
      return this.addProposal(canvas, selection)
    }, includeProject)
  }

  private addProposal(canvas: CanvasDoc, selection?: CanvasSelection) {
    return this.addCanvas(canvas, this.data.activeId || canvas.id, selection)
  }

  addExperiment(folder: string, experiment: Experiment, instruction: string, evidence: ResultEvidence) {
    return this.prepareExperiment(folder, experiment, instruction, evidence).save({})
  }

  async addExperimentWithSelection(folder: string, experiment: Experiment, instruction: string, evidence: ResultEvidence,
    includeProject?: ProjectAccess) {
    const { project, save } = this.prepareExperiment(folder, experiment, instruction, evidence)
    requireProjectAccess(project, includeProject)
    return this.withCanvasSelection(project, selection => {
      requireProjectAccess(project, includeProject)
      return save(selection)
    }, includeProject)
  }

  private prepareExperiment(folder: string, experiment: Experiment, instruction: string, evidence: ResultEvidence) {
    if (!validExperiment(experiment)) throw new Error('Invalid experiment.')
    const { checkout, origin, projectId } = experiment
    const sourceId = 'canvasId' in origin ? this.canvas(origin.canvasId).projectId : this.project(origin.projectId).id
    if (sourceId !== projectId) throw new Error('Invalid result source.')
    const project = { id: randomUUID(), folder: directory(folder), experiment }
    const canvas = resultProposal(project.id, instruction, evidence, checkout.branch)
    const save = (selection: CanvasSelection) => {
      if (this.data.projects.some(p => p.folder && !relative(p.folder, project.folder))) {
        throw new Error('This worktree already belongs to a project.')
      }
      checkedFolder(project)
      this.addCanvas(canvas, canvas.id, selection, { ...this.data, projects: [...this.data.projects, project] })
      return { project, canvas }
    }
    return { project, save }
  }

  private addCanvas(canvas: CanvasDoc, activeId: string,
    selection = newCanvasSelection(this.project(canvas.projectId).modelPreferences), data = this.data) {
    Object.assign(canvas.graph, selection)
    this.write(canvas)
    this.fresh.add(canvas)
    this.saveIndex({
      ...data, canvases: [...data.canvases, canvas], tabs: [...data.tabs, canvas.id], activeId,
    })
    return canvas
  }

  reviewCanvas(id: string, decision: unknown, nodeId?: unknown): CanvasDoc {
    const canvas = this.canvas(id)
    this.updateGraph(canvas, reviewedGraph(canvas.graph, decision, nodeId))
    return canvas
  }

  setTabs(tabs: unknown, activeId: unknown, pinnedTabs?: unknown) {
    if (!validTabs(this.data.canvases.map(c => c.id), tabs, activeId)) throw new Error('Invalid canvas tabs.')
    const order = tabs as string[]
    const { pinnedTabs: previous = [], ...data } = this.data
    const pins = pinnedTabs === undefined ? order.filter(id => previous.includes(id)) : pinnedTabs
    if (!Array.isArray(pins) || !isDeepStrictEqual(pins, order.slice(0, pins.length))) {
      throw new Error('Invalid pinned canvas tabs.')
    }
    this.saveIndex({ ...data, tabs: order, activeId: activeId as string, ...(pins.length && { pinnedTabs: pins }) })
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
      if (canvas.completed || canvas.run?.status === 'running' || canvas.lastInteractedAt === undefined) continue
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
    const project = this.project(canvas.projectId)
    const { folder, modelPreferences } = checkpointContext(project, canvas)
    const next = recoverInputs(settled(canvas), graph, folder, this.data.canvases, false, modelPreferences,
      this.unavailable)
    if (groups !== undefined) next.groups = normalizeCanvasGroups(graph, groups)
    const activity = activityAfterEdit(graph, next.activity)
    if (canvas.gitReviews) next.gitReviews = canvas.gitReviews.filter(r => graph.nodes.some(node => node.id === r.nodeId))
    const index = sameModelSettings(canvas.graph.modelSettings, graph.modelSettings) ? this.data
      : withPreference(this.data, project, 'lastCanvas', graph.modelSettings, true)
    this.writeRecovered({ ...next, activity, lastInteractedAt: Date.now() }, canvas, index)
  }

  begin(id: string, mode: RunMode) {
    return this.dispatch(id, mode).progress
  }

  savedLaunch(id: string, key: string) {
    return this.launches.get(id)?.find(item => item.key === key)
  }

  // Planning and dispatch recheck the same transitive inputs. Only dispatch
  // publishes the resulting checkpoint changes, even on linked canvases.
  runInputs(id: string) {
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
    return { canvas, folder, prior, sources }
  }

  dispatch(id: string, mode: RunMode, requestKey?: string) {
    const { canvas, folder, prior, sources } = this.runInputs(id)
    for (const doc of sources) {
      const previous = this.canvas(doc.id)
      if (!isDeepStrictEqual(doc, previous)) this.writeRecovered(doc, previous)
    }
    const { modelPreferences } = this.project(canvas.projectId)
    const { canvas: next, plan } = beginRun(prior, mode, folder, this.data.canvases, modelPreferences)
    const launch = requestKey ? {
      key: requestKey, mode: next.run.mode, runId: next.run.id, dispatchId: next.run.dispatchId,
    } : undefined
    this.write(next, canvas, this.data, launch)
    return { plan, progress: prior.progress }
  }

  isActive(id: string, dispatchId: string) {
    const { run } = this.canvas(id)
    return run?.dispatchId === dispatchId && run.status === 'running'
  }

  activity(id: string, event: Activity, dispatchId?: string) {
    const canvas = this.canvas(id)
    if (!accepts(canvas, dispatchId)) return
    const { activity, progress, run } = canvas
    // Worker IDs already include their attempt and step markers use the attempt
    // itself. Replies, steering and step summaries arrive with bare entry IDs.
    const attempt = run && (event.attemptId !== undefined || (event.kind !== 'tool' && !event.id.includes(':')))
      ? canvas.usageAttempts?.findLast(a => a.nodeId === event.nodeId) : undefined
    const attemptId = attempt?.status === 'running' ? attempt.attemptId : undefined
    // A late delta cannot revive a finished worker during a sibling or handoff step.
    if (event.attemptId !== undefined && event.attemptId !== attemptId) return
    const entryId = attemptId && event.id !== attemptId && !event.id.startsWith(attemptId + ':')
      ? attemptId + ':' + event.id : event.id
    const item = { ...event, ...(attemptId && { attemptId }), id: run ? run.dispatchId + ':' + entryId : entryId }
    const index = activity.findLastIndex(a => a.nodeId === item.nodeId && a.id === item.id)
    const previous = activity[index]
    // Moderation can withdraw a message already included in a checkpoint.
    if (item.kind === 'commentary' && !item.text) {
      if (previous?.kind !== 'commentary') return
      this.write({ ...canvas, activity: activity.toSpliced(index, 1) }, canvas)
      return item
    }
    const next = index < 0 ? [...activity, item] : activity.with(index, item)
    // Worker details and authoritative times can arrive after the state change.
    // Streaming updates remain transient until the next write.
    const agent = item.subagent
    const prior = previous?.subagent
    if (agent?.lifecycle && (!prior?.lifecycle || prior.id !== agent.id || prior.name !== agent.name ||
      prior.state !== agent.state || previous.startedAt !== item.startedAt || previous.endedAt !== item.endedAt)) {
      this.write({ ...canvas, activity: next }, canvas)
    } else canvas.activity = next
    // Confirmed user guidance must survive a close before this step returns.
    if (index < 0 && item.kind === 'steer' && !item.sender) {
      const running = progress.find(p => p.nodeId === item.nodeId && p.status === 'running')
      if (running?.handoff) {
        const developerSteering = [...(running.handoff.developerSteering ?? []), steeringText(item)]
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
    const activity = checkpointActivity(canvas.activity, undefined, event)
    this.write({ ...canvas, run, activity, usageAttempts: updateUsage(canvas.usageAttempts, event) }, canvas)
  }

  checkpoint(id: string, event: Progress, dispatchId?: string, usage?: UsageAttempt) {
    const canvas = this.canvas(id)
    if (!accepts(canvas, dispatchId, event.nodeId, usage)) return
    // A superseded attempt cannot finish its replacement.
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
      ...canvas, graph, progress, run, activity: checkpointActivity(canvas.activity, event, usage),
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
    this.finish(id, dispatchId, true)
  }

  interrupt(id: string, dispatchId?: string) {
    this.finish(id, dispatchId, false)
  }

  private finish(id: string, dispatchId: string | undefined, stop: boolean) {
    const canvas = this.canvas(id)
    if (!accepts(canvas, dispatchId)) return
    // A live dispatch keeps its own model through the last worker checkpoint.
    // Recheck defaults before Stop publishes additions from finished handoff steps.
    const approved = canvas.run?.agentNodeSettings
    const current = this.project(canvas.projectId).modelPreferences?.agentNode
    const checked = approved === undefined ? canvas : afterAgentModelChange(canvas, approved ?? undefined, current)
    const next = settled(checked, stop, Date.now())
    if (next !== canvas) this.write(next, canvas)
  }
}
