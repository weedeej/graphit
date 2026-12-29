import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import type { DesktopSession } from './background'
import type { Selection } from './canvas'
import type { ComposerState } from './chat-composer'
import type { CodexAnswer } from './codex-request'
import { sameEdge } from './graph-edits'
import { historyStep, reviewedHistory, updatedGroups } from './graph-history'
import { chooseCanvasModel, chooseModel, forgetProvider, withModelPreferences, withoutProviderPreferences } from './model-preferences'
import {
  activityAfterEdit, afterAgentModelChange, checkpointInputs, interruptProgress, prepareRun, retainCheckpoints, settledActivity,
} from './plan'
import type { ResultNote } from './result-evidence'
import type { RunState } from './run-state'
import {
  hasPending, interruptedUsage, normalizeCanvasGroups, updateUsage, validModelPreferences, type CanvasBase, type CanvasDoc, type CanvasGroupState,
  type ChoicePin, type Graph, type ModelPreferenceScope, type ModelSettings, type OpenedProject, type Progress, type PromptRequest,
  type RunMode, type SettingsChange,
} from './shared'
import { closeSelection, moveInStrip, openTab, reopenLast, togglePin, type TabNavigation } from './tab-navigation'

export type PendingPrompt = PromptRequest & { draftKey: object; sending?: boolean }

function pendingPrompt(request: PromptRequest): PendingPrompt {
  return { ...request, draftKey: {} }
}

// Keep drafts with the attempt when switching nodes or tabs.
export type NodeProgress = Progress & {
  resultDraftKey?: object
  steerId?: string
  pendingSteerId?: string
  composer?: ComposerState
}

export type Document = Omit<CanvasDoc, 'progress' | 'groups'> & {
  progress: NodeProgress[]
  // Every replacement names the graph and visible frames it was edited from.
  // A failed disk write can leave a local draft ahead of this base.
  base: CanvasBase
  // Keep deleted members here for Undo. Only project and persist members in the current graph.
  groups: CanvasGroupState[]
  past: Graph[]
  future: Graph[]
  selection: Selection
  showActivity: boolean
  // Local runs append after the existing history. Reattached runs already have entries in it.
  activityScope?: { start: number; dispatchId?: string }
  busy: boolean
  reviewing: boolean
  stopping: boolean
  unread: Set<string>
}

function latestAttempt(attempts: CanvasDoc['usageAttempts'], nodeId: string) {
  return attempts?.findLast(attempt => attempt.nodeId === nodeId)
}

export function withResultNotes(doc: Document, { nodeId, attemptId }: { nodeId: string; attemptId?: string },
  output: string, notes: ResultNote[], previous?: NodeProgress) {
  // A retry can replace the result before an event or save acknowledgement arrives.
  const index = doc.progress.findIndex(event => event.nodeId === nodeId)
  const result = doc.progress[index]
  const latest = latestAttempt(doc.usageAttempts, nodeId)
  if (!result || result.status === 'running' || result.output !== output ||
      latest?.status === 'running' || latest?.attemptId !== attemptId) return doc
  if (previous && (result.status !== previous.status || (!attemptId && result !== previous))) return doc
  const updated = { ...result, resultDraftKey: result.resultDraftKey ?? result }
  if (notes.length) updated.resultNotes = notes
  else delete updated.resultNotes
  return { ...doc, progress: doc.progress.with(index, updated) }
}

// The worker can finish before it acknowledges a steer. Keep its pending
// delivery or rejection in this window, separate from the saved result.
function settledProgress(event: Progress, previous?: NodeProgress): NodeProgress {
  if (!previous?.composer?.pending && !previous?.composer?.error) return event
  return { ...event, composer: previous.composer, pendingSteerId: previous.pendingSteerId }
}

function checkpointGraph(doc: Document, saved: Graph) {
  if (!doc.activityScope?.dispatchId || !doc.run) return saved
  // An external run used the saved graph, which can differ from the editor's draft.
  // Only additions are published with progress. Keep their assigned IDs for later edits.
  const original = new Set(doc.run.graph.nodes.map(node => node.id))
  const current = new Set(doc.graph.nodes.map(node => node.id))
  const additions = saved.nodes.filter(node => node.additionOf && current.has(node.additionOf)
    && !original.has(node.id) && !current.has(node.id))
  if (!additions.length) return doc.graph
  const ids = new Set(additions.map(node => node.id))
  return {
    ...doc.graph, nodes: [...doc.graph.nodes, ...additions],
    edges: [...doc.graph.edges, ...saved.edges.filter(edge => ids.has(edge.target))],
  }
}

function canvasBase({ graph, groups }: CanvasBase): CanvasBase {
  return { graph, groups: normalizeCanvasGroups(graph, groups) }
}

function openDocument(canvas: CanvasDoc, live?: DesktopSession['live']): Document {
  const run = live?.runs.find(run => run.canvasId === canvas.id)
  const progress = run ? canvas.progress.map(event => {
    if (event.status !== 'running') return event
    const attempt = latestAttempt(canvas.usageAttempts, event.nodeId)
    if (attempt && attempt.status !== 'running') return event
    const steer = live?.steers.find(({ target }) =>
      'canvasId' in target && target.canvasId === canvas.id && target.nodeId === event.nodeId)
    return steer ? { ...event, steerId: steer.steerId } : event
  }) : canvas.progress
  return {
    ...canvas, progress, base: canvasBase(canvas), groups: normalizeCanvasGroups(canvas.graph, canvas.groups),
    past: [], future: [], selection: null, showActivity: !!run,
    activityScope: run && { start: 0, dispatchId: run.dispatchId },
    busy: !!run, reviewing: false, stopping: run?.stopping ?? false, unread: new Set(),
  }
}

function finishRun(doc: Document, before: Graph, failed = false): Document {
  const endedAt = doc.run?.endedAt
  const unread = new Set(doc.unread)
  const stale = new Set(doc.run?.nodes?.filter(node => node.status === 'stale').map(node => node.nodeId))
  const progress = stale.size ? doc.progress.filter(event => !stale.has(event.nodeId)) : doc.progress
  if (!failed && progress.every(event => event.status === 'completed')) {
    const existing = new Set(before.nodes.map(node => node.id))
    for (const node of doc.graph.nodes) {
      if (node.additionOf && !existing.has(node.id)) unread.add(node.id)
    }
  }
  return {
    ...doc, unread, busy: false, stopping: false, activity: settledActivity(doc.activity, endedAt),
    activityScope: undefined,
    progress: failed ? progress.map(event => interruptProgress(event, endedAt)) : progress,
    usageAttempts: interruptedUsage(doc.usageAttempts, endedAt),
    showActivity: !failed && doc.showActivity && !!doc.activity.length,
  }
}

function selectionAfterEdit(selection: Selection, graph: Graph): Selection {
  if (selection === null) return null
  if (typeof selection === 'string') return graph.nodes.some(node => node.id === selection) ? selection : null
  if (selection instanceof Set) {
    const remaining = new Set(graph.nodes.filter(node => selection.has(node.id)).map(node => node.id))
    return remaining.size ? remaining : null
  }
  return graph.edges.find(edge => sameEdge(edge, selection)) ?? null
}

function reviewedDocument(doc: Document, canvas: CanvasDoc): Document {
  return {
    ...doc, ...canvas, base: canvasBase(canvas), groups: doc.groups, reviewing: false,
    ...reviewedHistory(doc, canvas),
  }
}

export function message(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}

async function saveGraph(doc: Document, next: CanvasBase) {
  try {
    await window.graphit.save(next.graph, doc.id, next.groups, doc.base)
  } catch (e) {
    throw new Error('Could not save the canvas. ' + message(e))
  }
}

export function useWorkspace(initial: DesktopSession, showSidebar?: () => void) {
  const [projects, setProjects] = useState(initial.projects)
  const [documents, setDocuments] = useState(() => initial.canvases.map(canvas => openDocument(canvas, initial.live)))
  const [autoCompleteDays, setSavedDays] = useState(initial.autoCompleteDays)
  const [navigation, navigate] = useState<TabNavigation>(() => ({
    tabs: initial.tabs, activeId: initial.activeId, pinnedTabs: initial.pinnedTabs ?? [], closed: [],
  }))
  const [choosing, setChoosing] = useState(false)
  const [prompts, setPrompts] = useState(() => initial.live?.prompts.map(pendingPrompt) ?? [])
  const currentPrompts = useRef(prompts)
  const [error, warn] = useState('')
  const { tabs, activeId, pinnedTabs } = navigation
  // External and reattached runs finish by dispatch ID. Local runs own their invoke promise.
  const active = useRef(new Map<string, { dispatchId?: string; previousDispatchId?: string; stopping: boolean }>(
    initial.live?.runs.map(({ canvasId, dispatchId, stopping }) => [canvasId, { dispatchId, stopping }]),
  ))
  // The desktop reply carries the saved run. Its run-ended event can arrive on either side of the reply.
  const localCompletions = useRef(new Map<string, {
    ended: Map<string, boolean>
    saved?: RunState
    onSuccess: (run: RunState) => void
  }>())

  function resolveCompletion(id: string) {
    const pending = localCompletions.current.get(id)
    if (!pending?.saved) return
    const success = pending.ended.get(pending.saved.dispatchId)
    if (success === undefined) return
    localCompletions.current.delete(id)
    if (success) pending.onSuccess(pending.saved)
  }

  const update = useCallback((id: string, change: (doc: Document) => Document) => {
    setDocuments(docs => docs.map(doc => doc.id === id ? change(doc) : doc))
  }, [])

  function interact(id: string) {
    const lastInteractedAt = Date.now()
    update(id, doc => ({ ...doc, lastInteractedAt }))
    window.graphit.interact?.(id).catch(e => warn(message(e)))
  }

  async function setAutoCompleteDays(days?: number) {
    await window.graphit.setAutoCompleteDays(days)
    setSavedDays(days)
  }

  function changeAgentModel(projectId: string, settings?: ModelSettings) {
    const before = projects.find(project => project.id === projectId)?.modelPreferences?.agentNode
    setDocuments(docs => docs.map(doc => doc.projectId === projectId && !doc.busy
      ? afterAgentModelChange(doc, before, settings) : doc))
  }

  async function setModelPreference(projectId: string, scope: 'quickChat' | 'agentNode', settings?: ModelSettings) {
    const saved = await window.graphit.setModelPreference(projectId, scope, settings)
    applyModelPreference(projectId, scope, saved[scope])
  }

  function applyModelPreference(projectId: string, scope: ModelPreferenceScope, settings?: ModelSettings) {
    if (scope === 'agentNode') changeAgentModel(projectId, settings)
    setProjects(prev => prev.map(project => {
      if (project.id !== projectId) return project
      const preferences = { ...project.modelPreferences }
      if (settings === undefined) delete preferences[scope]
      else preferences[scope] = settings
      return withModelPreferences(project, preferences)
    }))
  }

  function forgetProviderPreferences(id: string) {
    forgetProvider(id)
    for (const project of projects) {
      if (project.modelPreferences?.agentNode?.provider === id) changeAgentModel(project.id)
    }
    setProjects(prev => prev.map(project => withoutProviderPreferences(project, id)))
  }

  const settingsChanged = useEffectEvent((change: SettingsChange) => {
    switch (change.kind) {
      case 'autoComplete': return setSavedDays(change.days)
      case 'preference': return applyModelPreference(change.projectId, change.scope, change.settings)
      case 'providers':
        if (change.removed) forgetProviderPreferences(change.removed)
        return
      case 'model': {
        const { target, settings, lastInteractedAt } = change
        if ('chatId' in target) return
        // Merge into the current draft. The service already saved this edit.
        update(target.canvasId, doc => {
          if (doc.projectId !== target.projectId) return doc
          const choose = (graph: Graph) => target.nodeId === undefined ? chooseCanvasModel(graph, settings) : {
            ...graph, nodes: graph.nodes.map(node => node.id === target.nodeId ? chooseModel(node, settings) : node),
          }
          const graph = choose(doc.graph)
          const base = { ...doc.base, graph: doc.graph === doc.base.graph ? graph : choose(doc.base.graph) }
          return applyGraph({ ...doc, base }, graph, { past: [...doc.past, doc.graph], future: [] }, lastInteractedAt)
        })
      }
    }
  })
  useEffect(() => window.graphit.onSettingsChanged?.(change => settingsChanged(change)), [])

  async function setCanvasCompleted(id: string, completed: boolean) {
    try {
      await window.graphit.setCanvasCompleted(id, completed)
    } catch (e) {
      warn(message(e))
    }
  }

  useEffect(() => window.graphit.onCanvasCompletion?.((ids, completed, lastInteractedAt) => {
    const changed = new Set(ids)
    setDocuments(docs => docs.map(doc => changed.has(doc.id)
      ? { ...doc, completed, lastInteractedAt: lastInteractedAt ?? doc.lastInteractedAt }
      : doc))
  }), [])

  useEffect(() => window.graphit.onCanvasRenamed?.((id, title, lastInteractedAt) => {
    // Keep the editor's current draft and make the rename a single undo step.
    update(id, doc => {
      const graph = { ...doc.graph, title }
      const base = { ...doc.base, graph: doc.graph === doc.base.graph ? graph : { ...doc.base.graph, title } }
      if (doc.graph.title === title) return { ...doc, base }
      return {
        ...doc, graph, base, past: [...doc.past, doc.graph], future: [],
        lastInteractedAt: lastInteractedAt ?? doc.lastInteractedAt,
      }
    })
  }), [update])

  // An external project or tab selection can overtake a local newCanvas reply.
  const creatingFor = useRef<string | undefined>(undefined)
  const open = useCallback((id: string) => {
    creatingFor.current = undefined
    navigate(previous => openTab(previous, id))
  }, [])

  function dismiss(ids: Set<string>) {
    if (ids.has(activeId)) creatingFor.current = undefined
    navigate(previous => closeSelection(previous, ids))
  }

  function close(id: string) {
    dismiss(new Set([id]))
  }

  function closeTabs(id: string, mode: 'others' | 'right' | 'unpinned') {
    const anchor = tabs.indexOf(id)
    if (anchor < 0) return
    const start = mode === 'right' ? Math.max(pinnedTabs.length, anchor + 1) : pinnedTabs.length
    const ids = new Set(tabs.slice(start))
    if (mode === 'others') ids.delete(id)
    dismiss(ids)
  }

  function reopenTab() {
    const entry = navigation.closed.at(-1)
    if (!entry) return
    creatingFor.current = undefined
    interact(entry.id)
    navigate(reopenLast)
    return entry.id
  }

  function pinTab(id: string) {
    navigate(previous => togglePin(previous, id))
  }

  function moveTab(id: string, toIndex: number) {
    navigate(previous => moveInStrip(previous, id, toIndex))
  }

  const lastNavigation = useRef(navigation)
  useEffect(() => {
    if (lastNavigation.current === navigation) return
    lastNavigation.current = navigation
    window.graphit.setTabs(tabs, activeId, pinnedTabs).catch(e => warn(message(e)))
  }, [navigation])

  const openCanvas = useCallback((canvas: CanvasDoc) => {
    const lastInteractedAt = canvas.lastInteractedAt ?? Date.now()
    setDocuments(docs => docs.some(doc => doc.id === canvas.id)
      ? docs.map(doc => doc.id === canvas.id ? { ...doc, lastInteractedAt } : doc)
      : [...docs, openDocument({ ...canvas, lastInteractedAt })])
    open(canvas.id)
  }, [open])

  const openProject = useCallback(({ project, canvas }: OpenedProject) => {
    if (project.id !== creatingFor.current) creatingFor.current = undefined
    setProjects(prev => {
      const index = prev.findIndex(p => p.id === project.id)
      if (index < 0) return [...prev, project]
      // A folder selection can reattach a recovered project while preserving newer settings.
      return !prev[index].folder && project.folder ? prev.with(index, { ...prev[index], folder: project.folder }) : prev
    })
    if (canvas) openCanvas(canvas)
    else showSidebar?.()
  }, [openCanvas, showSidebar])

  useEffect(() => window.graphit.onProjectOpened?.(openProject), [openProject])
  useEffect(() => window.graphit.onCanvasProposed?.((canvas, project) => {
    if (project) return openProject({ project, canvas })
    // Ordinary proposals leave the originating node or Quick Chat in focus.
    if (!lastNavigation.current.activeId) creatingFor.current = undefined
    setDocuments(docs => docs.some(doc => doc.id === canvas.id) ? docs : [...docs, openDocument(canvas)])
    navigate(prev => openTab(prev, canvas.id, true))
  }), [openProject])

  useEffect(() => window.graphit.onResultNotesChanged?.((origin, output, notes) => {
    if ('canvasId' in origin) update(origin.canvasId, doc => withResultNotes(doc, origin, output, notes))
  }), [update])

  useEffect(() => window.graphit.onCanvasEdited?.((canvas, change) => {
    update(canvas.id, doc => {
      if (change === 'checkpoints') {
        // The same dispatch may have settled before its desktop reply arrives.
        if (doc.busy && !doc.run) return doc
        if (doc.run && canvas.run && doc.run.dispatchId !== canvas.run.dispatchId) return doc
        // Only withdraw invalid results. Surviving entries own the editor's
        // drafts and the local graph may already have retired more entries.
        const retained = new Set(canvas.progress.map(event => event.nodeId))
        return { ...doc, run: canvas.run, progress: doc.progress.filter(event => retained.has(event.nodeId)) }
      }
      if (change === 'review') return reviewedDocument(doc, canvas)
      const base = canvasBase(canvas)
      const groups = updatedGroups(doc, canvas)
      if (change === 'groups') {
        // Group changes can arrive during a run. Keep live progress and drafts.
        return { ...doc, base, groups, lastInteractedAt: canvas.lastInteractedAt }
      }
      if (change === 'refresh') {
        // A rejected write is not an undo step. The ordered event stream
        // also carries any edits made after the conflict was detected.
        const next = doc.busy && canvas.run?.status === 'running' ? doc : { ...doc, ...canvas }
        return {
          ...next, base, graph: canvas.graph, groups,
          selection: selectionAfterEdit(doc.selection, canvas.graph),
        }
      }
      // Use the saved checkpoints and keep deleted group members available for Undo.
      return {
        ...doc, ...canvas, base, groups, past: [...doc.past, doc.graph], future: [],
        selection: selectionAfterEdit(doc.selection, canvas.graph),
      }
    })
  }), [update])

  async function review(doc: Document, decision: 'accept' | 'reject', nodeId?: string) {
    if (doc.busy || doc.reviewing) return
    const { id } = doc
    update(id, prev => ({ ...prev, reviewing: true }))
    try {
      // Review reads the saved graph. Retry any unsaved edits before replacing the local copy.
      const base = canvasBase(doc)
      await saveGraph(doc, base)
      update(id, prev => prev.base === doc.base ? { ...prev, base } : prev)
      warn('')
      const canvas = await window.graphit.reviewCanvas(id, decision, nodeId, base)
      update(id, prev => prev.base === base ? reviewedDocument(prev, canvas) : { ...prev, reviewing: false })
    } catch (e) {
      update(id, prev => ({ ...prev, reviewing: false }))
      warn(message(e))
    }
  }

  async function choose({ projectId, empty, recoverProjectId }: { projectId?: string; empty?: boolean; recoverProjectId?: string }) {
    if (choosing) return
    setChoosing(true)
    creatingFor.current = projectId
    try {
      const result = projectId
        ? {
          project: undefined, canvas: await window.graphit.newCanvas(projectId, undefined, empty),
          interrupted: creatingFor.current !== projectId,
        }
        : await window.graphit.chooseWorkspace(recoverProjectId)
      if (!result) return
      if (result.project) openProject(result)
      else {
        const { canvas } = result
        if (!canvas) return
        if (canvas.projectId !== projectId || typeof canvas.id !== 'string' || !canvas.id.trim() ||
          documents.some(doc => doc.id === canvas.id)) throw new Error('Invalid new canvas.')
        openCanvas(canvas)
      }
      warn('')
      return result
    } catch (e) {
      warn(message(e))
    } finally {
      creatingFor.current = undefined
      setChoosing(false)
    }
  }

  // The node and inspector can both reply before React commits a disabled button.
  // Keep the claim until the registry withdraws this request, even across tab switches.
  function publishPrompts(next: PendingPrompt[]) {
    currentPrompts.current = next
    setPrompts(next)
  }

  useEffect(() => window.graphit.onPrompt?.(requests => {
    publishPrompts(requests.map(request => currentPrompts.current.find(previous =>
      previous.id === request.id && previous.attemptId === request.attemptId &&
      previous.canvasId === request.canvasId && previous.nodeId === request.nodeId &&
      previous.chatId === request.chatId) ?? pendingPrompt(request)))
  }), [])

  async function answerPrompt(request: PendingPrompt, ...args: [CodexAnswer | null, ChoicePin[]?]) {
    if (request.canvasId !== undefined && active.current.get(request.canvasId)?.stopping !== false) return
    const index = currentPrompts.current.indexOf(request)
    if (request.sending || index < 0) return
    const sending = { ...request, sending: true }
    publishPrompts(currentPrompts.current.with(index, sending))
    try {
      await window.graphit.answerPrompt(request.id, request.attemptId, ...args)
    } catch (e) {
      const current = currentPrompts.current.indexOf(sending)
      if (current < 0) return
      publishPrompts(currentPrompts.current.with(current, request))
      throw e
    }
  }

  useEffect(() => window.graphit.onBuildDecisions?.(event => {
    const { canvasId, dispatchId } = event
    const owner = active.current.get(canvasId)
    if (!owner || owner.previousDispatchId === dispatchId || (owner.dispatchId && owner.dispatchId !== dispatchId)) return
    update(canvasId, doc => {
      if (!doc.busy || (doc.run && doc.run.dispatchId !== dispatchId)) return doc
      if ('graph' in event) return { ...doc, run: event }
      return doc.run ? { ...doc, run: { ...doc.run, ...event } } : doc
    })
  }), [update])

  function clearRunPrompts(id: string) {
    // A previous run can finish before the final prompt withdrawal reaches this window.
    if (currentPrompts.current.some(p => p.canvasId === id)) {
      publishPrompts(currentPrompts.current.filter(p => p.canvasId !== id))
    }
  }

  useEffect(() => window.graphit.onRunStarted?.((run, progress, local) => {
    const { canvasId, dispatchId } = run
    const owner = active.current.get(canvasId)
    if (owner?.dispatchId === dispatchId || owner?.previousDispatchId === dispatchId) return
    if (local) {
      // A local invoke still owns completion. A late start must not revive a finished run.
      if (owner && !owner.dispatchId) update(canvasId, doc => doc.busy && !doc.run ? { ...doc, run, progress } : doc)
      return
    }
    localCompletions.current.delete(canvasId)
    active.current.set(canvasId, { dispatchId, stopping: false })
    clearRunPrompts(canvasId)
    // Keep the editor's graph, selection and history. The scheduler chose the retained checkpoints.
    update(canvasId, doc => ({
      ...doc, run, progress, busy: true, stopping: false, showActivity: !doc.selection,
      activityScope: { start: doc.activity.length, dispatchId },
    }))
  }), [update])

  useEffect(() => window.graphit.onRunStopping?.((id, dispatchId) => {
    const owner = active.current.get(id)
    if (!owner || owner.stopping || owner.previousDispatchId === dispatchId ||
      (owner.dispatchId && owner.dispatchId !== dispatchId)) return
    owner.stopping = true
    update(id, doc => ({ ...doc, stopping: true }))
  }), [update])

  useEffect(() => window.graphit.onRunEnded?.((id, dispatchId, error, saved) => {
    const pending = localCompletions.current.get(id)
    if (pending && !pending.ended.has(dispatchId)) {
      pending.ended.set(dispatchId, error === undefined && (!saved ||
        (saved.canvasId === id && saved.dispatchId === dispatchId && saved.status === 'completed')))
      resolveCompletion(id)
    }
    if (active.current.get(id)?.dispatchId !== dispatchId) return
    active.current.delete(id)
    update(id, doc => finishRun(saved ? { ...doc, run: saved } : doc, doc.run?.graph ?? doc.graph, error !== undefined))
    if (error !== undefined) warn(error)
  }), [update])

  useEffect(() => window.graphit.onUsage?.((event, id) => {
    update(id, doc => {
      if (!doc.busy && event.status === 'running') return doc
      const usageAttempts = updateUsage(doc.usageAttempts, event)
      // A handoff can keep the node running after its current turn ends.
      const previous = latestAttempt(doc.usageAttempts, event.nodeId)
      const latest = latestAttempt(usageAttempts, event.nodeId)
      if (latest?.status === 'running' && (!previous || latest.attemptId === previous.attemptId)) {
        return { ...doc, usageAttempts }
      }
      const progress = doc.progress.map(p => p.nodeId === event.nodeId && p.steerId
        ? { ...p, steerId: undefined } : p)
      return { ...doc, usageAttempts, progress }
    })
  }), [update])

  useEffect(() => window.graphit.onProgress((event, id, saved) => {
    update(id, doc => {
      if (!doc.busy && (event.status === 'running' ||
        doc.run?.nodes?.some(node => node.nodeId === event.nodeId && node.status === 'stale'))) return doc
      const previous = doc.progress.find(p => p.nodeId === event.nodeId)
      const result: NodeProgress = event.status === 'running' ? { ...event } : settledProgress(event, previous)
      if (previous?.status === 'running' && event.status === 'running') {
        // Drafts belong to the node. A steering ID belongs to a single live turn.
        result.composer = previous.composer
        result.pendingSteerId = previous.pendingSteerId
        const active = event.handoff?.steps.find(step => step.status === 'running')
        if (!event.handoff || (active?.attemptId &&
          previous.handoff?.steps.some(step => step.status === 'running' && step.attemptId === active.attemptId))) {
          result.steerId = previous.steerId
        }
      }
      const progress = [...doc.progress.filter(p => p.nodeId !== event.nodeId), result]
      if (!saved) return { ...doc, progress }
      const graph = checkpointGraph(doc, saved)
      const base = { ...doc.base, graph: saved }
      if (graph === doc.graph) return { ...doc, base, progress }
      return { ...doc, base, graph, progress, past: [...doc.past, doc.graph], future: [] }
    })
  }), [update])

  useEffect(() => window.graphit.onSteerReady?.((target, steerId) => {
    if (!('canvasId' in target)) return
    update(target.canvasId, doc => {
      const attempt = latestAttempt(doc.usageAttempts, target.nodeId)
      if (!doc.busy || (steerId && attempt && attempt.status !== 'running')) return doc
      return {
        ...doc, progress: doc.progress.map(p => p.nodeId === target.nodeId && p.status === 'running'
          ? { ...p, steerId: steerId || undefined } : p),
      }
    })
  }), [update])

  function changeComposer(id: string, turn: NodeProgress, composer: ComposerState) {
    update(id, doc => ({
      ...doc, progress: doc.progress.map(p => {
        if (p.nodeId !== turn.nodeId) return p
        if (p.steerId !== turn.steerId && (!turn.steerId || p.pendingSteerId !== turn.steerId)) return p
        return {
          ...p, pendingSteerId: composer.pending ? turn.steerId : undefined,
          composer: p.status === 'running' || composer.error ? composer : undefined,
        }
      }),
    }))
  }

  useEffect(() => window.graphit.onActivity?.((event, id) => {
    update(id, doc => {
      const index = doc.activity.findLastIndex(item => item.nodeId === event.nodeId && item.id === event.id)
      if (event.kind === 'commentary' && !event.text) {
        return index < 0 ? doc : { ...doc, activity: doc.activity.toSpliced(index, 1) }
      }
      const activity = index < 0 ? [...doc.activity, event] : doc.activity.with(index, event)
      return { ...doc, activity }
    })
  }), [update])

  function changeGroups(doc: Document, groups: CanvasGroupState[]) {
    const next = normalizeCanvasGroups(doc.base.graph, groups)
    const base = { ...doc.base, groups: next }
    update(doc.id, prev => prev.base === doc.base ? { ...prev, base, groups } : prev)
    window.graphit.setCanvasGroups(doc.id, next, doc.base).catch(e => {
      update(doc.id, prev => prev.base === base ? { ...prev, base: doc.base } : prev)
      warn('Could not save the canvas. ' + message(e))
    })
  }

  function applyGraph(doc: Document, graph: Graph, history: Pick<Document, 'past' | 'future'>,
    lastInteractedAt = doc.lastInteractedAt) {
    const preferences = projects.find(project => project.id === doc.projectId)?.modelPreferences
    const { progress, run } = doc.run || doc.progress.length ? retainCheckpoints(doc, checkpointInputs(doc, graph, preferences)) : doc
    return { ...doc, ...history, graph, progress, run, activity: activityAfterEdit(graph, doc.activity), lastInteractedAt }
  }

  function changeGraph(doc: Document, graph: Graph, history: Pick<Document, 'past' | 'future'>) {
    if (doc.busy || doc.reviewing) return
    const lastInteractedAt = Date.now()
    const base = canvasBase({ graph, groups: doc.groups })
    update(doc.id, prev => prev.base === doc.base
      ? applyGraph({ ...prev, base }, graph, history, lastInteractedAt) : prev)
    warn('')
    saveGraph(doc, base).catch(e => {
      update(doc.id, prev => prev.base === base ? { ...prev, base: doc.base } : prev)
      warn(message(e))
    })
  }

  function editGraph(doc: Document, next: Graph, merge = false) {
    changeGraph(doc, next, { past: merge ? doc.past : [...doc.past, doc.graph], future: [] })
  }

  function setCanvasModel(doc: Document, settings?: ModelSettings) {
    if (!validModelPreferences({ lastCanvas: settings })) return warn('Invalid model settings.')
    editGraph(doc, chooseCanvasModel(doc.graph, settings))
  }

  function travel(doc: Document, back: boolean) {
    if (doc.busy || doc.reviewing) return false
    const next = historyStep(doc, back)
    if (!next) return false
    changeGraph(doc, next.graph, { past: next.past, future: next.future })
    return true
  }

  async function run(doc: Document, mode: RunMode, onSuccess?: (run: RunState) => void) {
    if (doc.busy || doc.reviewing || hasPending(doc.graph) || active.current.has(doc.id)) return
    const { id } = doc
    const owner = { stopping: false, previousDispatchId: doc.run?.dispatchId }
    const base = { ...doc.base, graph: doc.graph }
    active.current.set(id, owner)
    if (onSuccess) localCompletions.current.set(id, { ended: new Map(), onSuccess })
    else localCompletions.current.delete(id)
    clearRunPrompts(id)
    let retained: Progress[] | undefined
    try {
      const progress = prepareRun(doc.graph, doc.progress, mode, doc.run).retained
      retained = progress
      update(id, prev => ({
        ...prev, base, progress, run: undefined, selection: null, showActivity: true, busy: true, stopping: false,
        activityScope: { start: prev.activity.length },
      }))
      warn('')
      const saved = await window.graphit.run(doc.graph, id, mode, doc.base)
      // Another client may already own this canvas by the time the IPC reply arrives.
      if (active.current.get(id) !== owner) return
      update(id, prev => {
        // A retry can start with stale siblings. Preserve only checkpoints
        // retired after the saved result, in this dispatch's fixed node order.
        const retired = saved && prev.run?.dispatchId === saved.dispatchId &&
          prev.run.nodes.some((node, i) => node.status === 'stale' && saved.nodes[i]?.status !== 'stale')
        return finishRun(saved && !retired ? { ...prev, run: saved } : prev, doc.graph)
      })
      const pending = localCompletions.current.get(id)
      if (pending && !owner.stopping && saved?.status === 'completed' && saved.canvasId === id &&
        saved.dispatchId && saved.dispatchId !== doc.run?.dispatchId) pending.saved = saved
    } catch (e) {
      if (active.current.get(id) !== owner) return
      // A rejected run can already have committed results. The invoke reply can
      // even arrive before progress, so also check for new saved attempts.
      const saved = retained && await window.graphit.load()
        .then(library => library.canvases.find(canvas => canvas.id === id)).catch(() => undefined)
      if (active.current.get(id) !== owner) return
      const known = new Set(doc.usageAttempts?.map(attempt => attempt.attemptId))
      const newDispatch = saved?.run && saved.run.dispatchId !== doc.run?.dispatchId &&
        (saved.run.startedAt !== undefined || saved.run.buildDecisions ||
          saved.usageAttempts?.some(attempt => !known.has(attempt.attemptId)))
      update(id, prev => {
        if (prev.base !== base && prev.graph !== doc.graph && prev.run?.status !== 'running') {
          return finishRun(prev, doc.graph, true)
        }
        // No committed event means dispatch may have failed before saving local edits.
        const started = retained && (prev.progress !== retained || newDispatch)
        const current = started ? saved ?? prev : doc
        const progress = current !== saved ? current.progress : saved.progress.map(event => {
          const { nodeId } = event
          if (latestAttempt(prev.usageAttempts, nodeId)?.attemptId !== latestAttempt(saved.usageAttempts, nodeId)?.attemptId) {
            return event
          }
          return settledProgress(event, prev.progress.find(p => p.nodeId === nodeId))
        })
        return finishRun({
          ...prev, base: current === doc ? doc.base : canvasBase(current), graph: current.graph, run: current.run, progress,
          usageAttempts: current.usageAttempts, activity: current.activity,
        }, doc.graph, true)
      })
      warn(message(e))
    } finally {
      if (active.current.get(id) === owner) {
        active.current.delete(id)
        if (localCompletions.current.get(id)?.saved) resolveCompletion(id)
        else localCompletions.current.delete(id)
      }
    }
  }

  function stop(id: string) {
    const owner = active.current.get(id)
    if (!owner || owner.stopping) return
    owner.stopping = true
    update(id, doc => ({ ...doc, stopping: true }))
    window.graphit.stop(id).catch(e => {
      if (active.current.get(id) !== owner) return
      owner.stopping = false
      update(id, doc => ({ ...doc, stopping: false }))
      warn(message(e))
    })
  }

  const livePrompts = prompts.filter(request => {
    if (request.canvasId === undefined) return true
    const doc = documents.find(doc => doc.id === request.canvasId)
    if (!doc?.busy || !doc.progress.some(p => p.nodeId === request.nodeId && p.status === 'running')) return false
    const latest = latestAttempt(doc.usageAttempts, request.nodeId)
    return !latest || (latest.status === 'running' && latest.attemptId === request.attemptId)
  })

  return {
    projects, documents, tabs, pinnedTabs, activeId, open, close, closeTabs, reopenTab, pinTab, moveTab, choose, choosing,
    autoCompleteDays, setAutoCompleteDays, setModelPreference, forgetProviderPreferences, setCanvasCompleted,
    prompts: livePrompts, answerPrompt, error, warn, update, interact, editGraph, setCanvasModel, travel,
    changeGroups, changeComposer, review, run, stop,
  }
}

export type Workspace = ReturnType<typeof useWorkspace>
