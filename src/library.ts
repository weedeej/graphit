import { createHmac, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { withAdditions } from './additions'
import type { BuildDecision } from './build-needs'
import { commitId, verifyWorktree } from './git-worktree'
import { checkGraph, discardLegacyWriteScopes, loadGraph, saveJson, withSnapshot } from './graph-store'
import type { GitReviewState } from './git-review'
import { gitReviewKey, type GitReviewFile } from './git-types'
import { validateHandoff } from './handoff'
import { interactionDays } from './interaction-time'
import { inheritedSelection, type TaskPreference } from './model-preferences'
import { referenceTargets } from './node-context'
import { activityAfterEdit, interruptProgress, runOrder, settledActivity } from './plan'
import { checkPinDraft, checkProjectPins, validPinSource, type PinSource, type ProjectPin } from './project-pins'
import { checkProposalEdit, proposedGraph, reviewedGraph, withPeerRestart } from './proposals'
import { validResultEvidence, validResultNotes, type ResultEvidence } from './result-evidence'
import { referenceKey } from './run-references'
import {
  advanceRun, beginRun, canContinueAppRestart, canRelaunchApp, recoverInputs, settleRun, updateAppRestart,
  updateAppRestartSteering, validBuildDecisions, validDecision, validRun,
  type AppRestartRequest, type PendingDecision,
} from './run-state'
import {
  example, hasPending, interruptedUsage, updateUsage, validResultOrigin, type UsageAttempt, type Activity,
  type CanvasDoc, type Experiment, type Graph, type Library, type ModelSettings,
  type Progress, type Project, type RunMode, type Step,
} from './shared'
import type { RestartSteering } from './worker-restart'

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

// Older reviews dropped the pending flag without recording who wrote the task.
// Only the original proposal can identify unchanged peer instructions.
function restorePeerRestarts(doc: CanvasDoc, folder: string) {
  const candidates = [...doc.graph.nodes, ...(doc.run?.graph.nodes ?? [])].filter(node =>
    node.additionOf === undefined && !node.peerRestart && node.restartApp === undefined && withPeerRestart(node).peerRestart &&
    !doc.run?.appRestarts?.some(record => record.nodeId === node.id))
  if (!candidates.length) return false
  let original
  try {
    const versions = join(folder, 'versions')
    const first = readdirSync(versions).filter(file => file.endsWith('.json')).sort()[0]
    if (!first) return false
    original = readOptional(join(versions, first))
    checkGraph(original)
  } catch { return false } // Missing or damaged history must not prevent opening the canvas.
  const proposed = new Map(original.nodes.filter(n => (n.pending || n.rejected) && !n.resultEvidence)
    .map(node => [node.id, node.instruction]))
  const matches = candidates.filter(node => proposed.get(node.id) === node.instruction)
  for (const node of matches) node.peerRestart = true
  return matches.length > 0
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
    const canvases = ids.map(id => {
      const path = join(this.folder(id), 'canvas.json')
      const doc = readOptional(path) as CanvasDoc | undefined
      if (!doc || doc.id !== id || !projects.some(p => p.id === doc.projectId) ||
        (doc.completed !== undefined && typeof doc.completed !== 'boolean') ||
        !Array.isArray(doc.progress) || !Array.isArray(doc.activity)) throw new Error('Invalid canvas at ' + path)
      checkGraph(doc.graph)
      if ((hasPending(doc.graph) && (doc.progress.length || doc.activity.length)) ||
        (doc.usageAttempts !== undefined && (!Array.isArray(doc.usageAttempts) ||
          !doc.usageAttempts.every(a => typeof a?.attemptId === 'string' && a.attemptId.trim() && typeof a.nodeId === 'string' &&
            (a.stepIndex === undefined || (Number.isSafeInteger(a.stepIndex) && a.stepIndex >= 0)) &&
            ['running', 'stopped', 'failed', 'completed'].includes(a.status)))) ||
        !validRun(doc)) throw new Error('Invalid checkpoint at ' + path)
      discardLegacyWriteScopes(doc.graph)
      if (doc.run) discardLegacyWriteScopes(doc.run.graph)
      const tasks = new Map((doc.run?.graph ?? doc.graph).nodes.filter(n => !n.additionOf && !n.rejected).map(n => [n.id, n]))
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
    for (const project of projects) checkProjectPins(project, canvases)
    this.data = { projects, canvases, tabs, activeId, ...(autoCompleteDays !== undefined && { autoCompleteDays }) }
    const migrated = new Set<string>()
    const restored = this.recover(canvases.map(doc => {
      if (restorePeerRestarts(doc, this.folder(doc.id))) migrated.add(doc.id)
      return restoredCanvas(doc)
    }), true)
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

  edit(id: string, graph: Graph) {
    const canvas = this.canvas(id)
    if (isDeepStrictEqual(canvas.graph, graph)) return
    checkGraph(graph)
    checkProposalEdit(canvas.graph, graph)
    this.updateGraph(canvas, graph)
  }

  private updateGraph(canvas: CanvasDoc, graph: Graph) {
    const next = recoverInputs(settled(canvas), graph, this.project(canvas.projectId).folder, this.data.canvases)
    const activity = activityAfterEdit(graph, canvas.activity)
    if (canvas.gitReviews) next.gitReviews = canvas.gitReviews.filter(r => graph.nodes.some(node => node.id === r.nodeId))
    this.write({ ...next, activity, lastInteractedAt: Date.now() }, canvas)
  }

  begin(id: string, mode: RunMode, preferences: TaskPreference[] = [], continuingRetry = false) {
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
    this.write(beginRun(prior, mode, preferences, folder, this.data.canvases, continuingRetry), canvas)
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

  steerAppRestart(id: string, dispatchId: string, nodeId: string, steering: RestartSteering) {
    const canvas = this.canvas(id)
    const run = updateAppRestartSteering(canvas, dispatchId, nodeId, steering)
    if (!run) return false
    this.write({ ...canvas, run }, canvas)
    return true
  }

  requestAppRestart(request: AppRestartRequest, conditionMet = false) {
    return this.saveAppRestart(request, 'pending', conditionMet)
  }

  consumeAppRestart(request: AppRestartRequest) {
    return this.saveAppRestart(request, 'consumed')
  }

  private saveAppRestart(request: AppRestartRequest, state: 'pending' | 'consumed', conditionMet = false) {
    const canvas = this.data.canvases.find(doc => doc.id === request?.canvasId)
    if (!canvas) return false
    const run = updateAppRestart(canvas, request, state, conditionMet)
    if (!run) return false
    // A relaunch is safe only after the consumed record has reached disk.
    this.write({ ...canvas, run }, canvas)
    return true
  }

  // Only the relaunch arguments carry the key. Bind each continuation to its
  // exact checkpoint, project pins and the inputs of tasks still to dispatch.
  private restartDigest(token: string, doc: CanvasDoc, canvases: CanvasDoc[]) {
    const references = runOrder(doc.graph).map(node => referenceKey(node, doc, canvases))
    return createHmac('sha256', token).update(JSON.stringify([this.project(doc.projectId), doc, references])).digest('hex')
  }

  prepareAppRestart(requests: AppRestartRequest[]) {
    if (!requests.length) return
    const targets = new Map<string, CanvasDoc>()
    for (const request of requests) {
      const doc = targets.get(request.canvasId) ?? this.data.canvases.find(c => c.id === request.canvasId)
      if (!doc) return
      const run = updateAppRestart(doc, request, 'consumed')
      if (!run) return
      targets.set(doc.id, { ...doc, run })
    }
    // Drain all workers before settling any canvas. A late handoff, Stop or
    // replacement attempt must not be overwritten by another canvas's request.
    if (this.data.canvases.some(c => c.run?.status === 'running' && !targets.has(c.id))) return
    for (const [id, doc] of targets) {
      if (doc.run?.appRestarts?.some(r => r.state === 'pending') || doc.usageAttempts?.some(a => a.status === 'running')) return
      this.workspace(id)
      targets.set(id, settled(doc))
    }
    const canvases = this.recover(this.data.canvases.map(doc => targets.get(doc.id) ?? doc), true)
    const token = randomUUID()
    const markers = []
    for (const [canvasId, doc] of targets) {
      if (!isDeepStrictEqual(doc, canvases.find(c => c.id === canvasId)) || !canRelaunchApp(doc)) return
      markers.push({ canvasId, digest: this.restartDigest(token, doc, canvases) })
    }
    // Publish permission last. A partial write leaves ordinary checkpoints
    // available for manual recovery, never permission for a partial restart.
    for (const doc of targets.values()) this.write(doc, this.canvas(doc.id))
    saveJson(this.appRestartPath, markers)
    return token
  }

  cancelAppRestart() {
    rmSync(this.appRestartPath, { force: true })
  }

  failAppRestart(id: string, dispatchId: string) {
    const canvas = this.canvas(id)
    const { run } = canvas
    if (run?.dispatchId !== dispatchId || !run.appRestarts?.some(record =>
      record.dispatchId === dispatchId && record.state === 'consumed')) return
    const appRestarts = run.appRestarts.map(record => record.dispatchId === dispatchId && record.state === 'consumed'
      ? { ...record, relaunchFailed: true as const } : record)
    const updated = { ...run, appRestarts }
    this.write({ ...canvas, run: updated }, canvas)
    return updated
  }

  takeAppRestart(token?: string): CanvasDoc[] {
    let markers: unknown
    try {
      const saved = readFileSync(this.appRestartPath, 'utf8')
      // Claim once before validating or starting work, even on a normal launch.
      unlinkSync(this.appRestartPath)
      if (!token) return []
      markers = JSON.parse(saved)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error(error)
      return []
    }
    if (!Array.isArray(markers)) return []
    const opened = new Set<string>()
    const ready: CanvasDoc[] = []
    const { canvases, tabs, activeId } = this.data
    for (const marker of markers) {
      const doc = canvases.find(c => c.id === marker?.canvasId)
      if (!doc || opened.has(doc.id) || this.restartDigest(token, doc, canvases) !== marker.digest) continue
      opened.add(doc.id)
      if (!canContinueAppRestart(doc)) continue
      try {
        this.workspace(doc.id)
        ready.push(doc)
      } catch (error) {
        // Keep the tab available even if the project moved while restarting.
        console.error(error)
      }
    }
    if (opened.size) {
      const [first] = opened
      this.setTabs([...new Set([...tabs, ...opened])], opened.has(activeId) ? activeId : first)
    }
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
  }

  interrupt(id: string, dispatchId?: string) {
    const canvas = this.canvas(id)
    if (!accepts(canvas, dispatchId)) return
    const next = settled(canvas)
    if (next !== canvas) this.write(next, canvas)
  }
}
