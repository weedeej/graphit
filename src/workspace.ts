import { useCallback, useEffect, useRef, useState } from 'react'
import type { DesktopSession } from './background'
import type { Selection } from './canvas'
import type { ComposerState } from './chat-composer'
import { dispatchModel, lastModelSettings, taskPreferences } from './model-preferences'
import { activityAfterEdit, interruptProgress, progressAfterEdit, prepareRun, settledActivity } from './plan'
import {
  hasPending, interruptedUsage, updateUsage, type Activity, type CanvasDoc, type Graph, type Progress, type PromptRequest, type RunMode,
} from './shared'

// Keep drafts with the attempt when switching nodes or tabs.
export type NodeProgress = Progress & {
  steerId?: string
  pendingSteerId?: string
  composer?: ComposerState
}

export type Document = Omit<CanvasDoc, 'progress'> & {
  progress: NodeProgress[]
  liveActivity: ReadonlyMap<string, readonly Activity[]>
  past: Graph[]
  future: Graph[]
  selection: Selection
  showActivity: boolean
  busy: boolean
  reviewing: boolean
  stopping: boolean
  unread: Set<string>
}

function openDocument(canvas: CanvasDoc, live?: DesktopSession['live']): Document {
  const run = live?.runs.find(run => run.canvasId === canvas.id)
  const liveActivity = new Map<string, Activity[]>()
  const progress = run ? canvas.progress.map(event => {
    if (event.status !== 'running') return event
    liveActivity.set(event.nodeId, [])
    const steer = live?.steers.find(({ target }) =>
      'canvasId' in target && target.canvasId === canvas.id && target.nodeId === event.nodeId)
    return steer ? { ...event, steerId: steer.steerId } : event
  }) : canvas.progress
  // History survives retries. LibraryStore prefixes each row with its dispatch ID.
  if (run) {
    for (const item of canvas.activity) {
      if (item.id.startsWith(run.dispatchId + ':')) liveActivity.get(item.nodeId)?.push(item)
    }
  }
  return {
    ...canvas, progress, liveActivity, past: [], future: [], selection: null, showActivity: !!run,
    busy: !!run, reviewing: false, stopping: run?.stopping ?? false, unread: new Set(),
  }
}

function updateActivity(items: readonly Activity[], event: Activity) {
  const index = items.findLastIndex(item => item.nodeId === event.nodeId && item.id === event.id)
  return index < 0 ? [...items, event] : items.with(index, event)
}

function finishRun(doc: Document, before: Graph, failed = false): Document {
  const unread = new Set(doc.unread)
  if (!failed && doc.progress.every(event => event.status === 'completed')) {
    const existing = new Set(before.nodes.map(node => node.id))
    for (const node of doc.graph.nodes) {
      if (node.additionOf && !existing.has(node.id)) unread.add(node.id)
    }
  }
  return {
    ...doc, unread, busy: false, stopping: false, activity: settledActivity(doc.activity), liveActivity: new Map(),
    progress: failed ? doc.progress.map(interruptProgress) : doc.progress,
    usageAttempts: interruptedUsage(doc.usageAttempts),
    showActivity: !failed && doc.showActivity && !!doc.activity.length,
  }
}

export function message(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}

async function saveGraph(graph: Graph, id: string) {
  try {
    await window.graphit.save(graph, id)
  } catch (e) {
    throw new Error('Could not save the canvas. ' + message(e))
  }
}

export function useWorkspace(initial: DesktopSession) {
  const [projects, setProjects] = useState(initial.projects)
  const [documents, setDocuments] = useState(() => initial.canvases.map(canvas => openDocument(canvas, initial.live)))
  const [navigation, navigate] = useState({ tabs: initial.tabs, activeId: initial.activeId })
  const [choosing, setChoosing] = useState(false)
  const [prompts, setPrompts] = useState<PromptRequest[]>(initial.live?.prompts ?? [])
  const [error, warn] = useState('')
  const { tabs, activeId } = navigation
  // Reattached runs finish by dispatch ID. Locally started runs own their invoke promise.
  const active = useRef(new Map<string, string | symbol>(initial.live?.runs.map(run => [run.canvasId, run.dispatchId])))

  const update = useCallback((id: string, change: (doc: Document) => Document) => {
    setDocuments(docs => docs.map(doc => doc.id === id ? change(doc) : doc))
  }, [])

  function interact(id: string) {
    const lastInteractedAt = Date.now()
    update(id, doc => ({ ...doc, lastInteractedAt }))
    window.graphit.interact?.(id).catch(e => warn(message(e)))
  }

  const open = useCallback((id: string) => {
    navigate(previous => previous.activeId === id ? previous : {
      tabs: previous.tabs.includes(id) ? previous.tabs : [...previous.tabs, id], activeId: id,
    })
  }, [])

  function close(id: string) {
    navigate(previous => {
      const next = previous.tabs.filter(tab => tab !== id)
      const neighbor = next[previous.tabs.indexOf(id)] ?? next.at(-1) ?? ''
      return { tabs: next, activeId: previous.activeId === id ? neighbor : previous.activeId }
    })
  }

  const lastNavigation = useRef(navigation)
  useEffect(() => {
    if (lastNavigation.current === navigation) return
    lastNavigation.current = navigation
    window.graphit.setTabs(tabs, activeId).catch(e => warn(message(e)))
  }, [navigation])

  useEffect(() => window.graphit.onCanvasProposed?.((canvas, project) => {
    setDocuments(docs => docs.some(doc => doc.id === canvas.id) ? docs : [...docs, openDocument(canvas)])
    if (project) {
      setProjects(prev => prev.some(p => p.id === project.id) ? prev : [...prev, project])
      open(canvas.id)
      return
    }
    // Ordinary proposals leave the originating node or Quick Chat in focus.
    navigate(prev => prev.tabs.includes(canvas.id) ? prev : {
      tabs: [...prev.tabs, canvas.id], activeId: prev.activeId || canvas.id,
    })
  }), [open])

  async function review(doc: Document, decision: 'accept' | 'reject', nodeId?: string) {
    if (doc.busy || doc.reviewing) return
    const { id } = doc
    update(id, prev => ({ ...prev, reviewing: true }))
    try {
      // Review reads the saved graph. Retry any unsaved edits before replacing the local copy.
      await saveGraph(doc.graph, id)
      warn('')
      const canvas = await window.graphit.reviewCanvas(id, decision, nodeId, lastModelSettings(doc.projectId))
      // Keep field edits undoable without rolling back a decision or its initial model settings.
      const reviewed = new Map(canvas.graph.nodes.filter(node => !node.pending).map(node => [node.id, node]))
      function keepDecision(graph: Graph): Graph {
        const nodes = graph.nodes.map(node => {
          const current = reviewed.get(node.id)
          if (!current) return node
          if (node.pending) return current
          if (node.rejected && !current.rejected) {
            const { rejected, ...accepted } = node
            return accepted
          }
          return node
        })
        return { ...graph, nodes }
      }
      update(id, prev => ({
        ...prev, ...canvas, reviewing: false,
        past: prev.past.map(keepDecision), future: prev.future.map(keepDecision),
      }))
    } catch (e) {
      update(id, prev => ({ ...prev, reviewing: false }))
      warn(message(e))
    }
  }

  async function choose(projectId?: string) {
    if (choosing) return
    setChoosing(true)
    try {
      const result = projectId
        ? { project: undefined, canvas: await window.graphit.newCanvas(projectId, lastModelSettings(projectId)) }
        : await window.graphit.chooseWorkspace()
      if (!result) return
      const { project, canvas } = result
      if (project) setProjects(prev => prev.some(p => p.id === project.id) ? prev : [...prev, project])
      const lastInteractedAt = canvas.lastInteractedAt ?? Date.now()
      setDocuments(docs => docs.some(doc => doc.id === canvas.id)
        ? docs.map(doc => doc.id === canvas.id ? { ...doc, lastInteractedAt } : doc)
        : [...docs, openDocument({ ...canvas, lastInteractedAt })])
      open(canvas.id)
      warn('')
      return canvas.id
    } catch (e) {
      warn(message(e))
    } finally {
      setChoosing(false)
    }
  }

  useEffect(() => window.graphit.onPrompt?.(setPrompts), [])

  useEffect(() => window.graphit.onBuildDecisions?.(event => {
    const { canvasId, dispatchId } = event
    const owner = active.current.get(canvasId)
    if (!owner || (typeof owner === 'string' && owner !== dispatchId)) return
    update(canvasId, doc => {
      if (!doc.busy || (doc.run && doc.run.dispatchId !== dispatchId)) return doc
      if ('graph' in event) return { ...doc, run: event }
      return doc.run ? { ...doc, run: { ...doc.run, ...event } } : doc
    })
  }), [update])

  useEffect(() => window.graphit.onRunEnded?.((id, dispatchId, error) => {
    if (active.current.get(id) !== dispatchId) return
    active.current.delete(id)
    update(id, doc => finishRun(doc, doc.run?.graph ?? doc.graph, error !== undefined))
    if (error !== undefined) warn(error)
  }), [update])

  useEffect(() => window.graphit.onUsage?.((event, id) => {
    update(id, doc => !doc.busy && event.status === 'running' ? doc
      : { ...doc, usageAttempts: updateUsage(doc.usageAttempts, event) })
  }), [update])

  useEffect(() => window.graphit.onProgress((event, id, graph) => {
    update(id, doc => {
      if (!doc.busy && event.status === 'running') return doc
      const previous = doc.progress.find(p => p.nodeId === event.nodeId)
      const result: NodeProgress = { ...event }
      if (previous?.status === 'running') {
        // Drafts belong to the node. A steering ID belongs to a single live turn.
        if (event.status === 'running' || previous.composer?.error || previous.composer?.pending) {
          result.composer = previous.composer
          result.pendingSteerId = previous.pendingSteerId
        }
        const active = event.handoff?.steps.find(step => step.status === 'running')
        if (event.status === 'running' && (!event.handoff || (active?.attemptId &&
          previous.handoff?.steps.some(step => step.status === 'running' && step.attemptId === active.attemptId)))) {
          result.steerId = previous.steerId
        }
      }
      const progress = [...doc.progress.filter(p => p.nodeId !== event.nodeId), result]
      const liveActivity = new Map(doc.liveActivity)
      if (event.status !== 'running') liveActivity.delete(event.nodeId)
      else if (!liveActivity.has(event.nodeId)) liveActivity.set(event.nodeId, [])
      if (!graph) return { ...doc, progress, liveActivity }
      return { ...doc, graph, progress, liveActivity, past: [...doc.past, doc.graph], future: [] }
    })
  }), [update])

  useEffect(() => window.graphit.onSteerReady?.((target, steerId) => {
    if (!('canvasId' in target)) return
    update(target.canvasId, doc => ({
      ...doc, progress: doc.progress.map(p => p.nodeId === target.nodeId && p.status === 'running'
        ? { ...p, steerId } : p),
    }))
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
      const activity = updateActivity(doc.activity, event)
      const rows = doc.liveActivity.get(event.nodeId)
      if (!rows) return { ...doc, activity }
      const liveActivity = new Map(doc.liveActivity).set(event.nodeId, updateActivity(rows, event))
      return { ...doc, activity, liveActivity }
    })
  }), [update])

  function changeGraph(doc: Document, graph: Graph, history: Pick<Document, 'past' | 'future'>) {
    if (doc.busy || doc.reviewing) return
    const progress = progressAfterEdit(doc.graph, graph, doc.progress)
    let { run } = doc
    if (run?.buildDecisions?.length) {
      // A blocked child can have a decision without a worker checkpoint.
      const children = run.buildDecisions.map(d => ({ nodeId: d.childId, status: 'running' as const }))
      const valid = new Set(progressAfterEdit(doc.graph, graph, children).map(p => p.nodeId))
      run = { ...run, buildDecisions: run.buildDecisions.filter(d => valid.has(d.childId)) }
    }
    const lastInteractedAt = Date.now()
    update(doc.id, prev => ({
      ...prev, ...history, graph, progress, run, activity: activityAfterEdit(graph, prev.activity), lastInteractedAt,
    }))
    warn('')
    saveGraph(graph, doc.id).catch(e => warn(message(e)))
  }

  async function run(doc: Document, mode: RunMode) {
    if (doc.busy || doc.reviewing || hasPending(doc.graph) || active.current.has(doc.id)) return
    const { id } = doc
    active.current.set(id, Symbol())
    let retained: Progress[] | undefined
    try {
      const { retained: progress, pending } = prepareRun(doc.graph, doc.progress, mode)
      const tasks = new Set(pending)
      const preferences = taskPreferences(doc.projectId)
      const nodes = doc.graph.nodes.map(node => tasks.has(node) ? dispatchModel(node, preferences) : node)
      const graph = { ...doc.graph, nodes }
      retained = progress
      update(id, prev => ({
        ...prev, graph, progress, run: undefined, selection: null, showActivity: true, busy: true, stopping: false,
      }))
      warn('')
      const saved = await window.graphit.run(graph, id, mode, preferences)
      update(id, prev => finishRun(saved ? { ...prev, run: saved } : prev, doc.graph))
    } catch (e) {
      // A rejected run can already have committed results. The invoke reply can
      // even arrive before progress, so also check for new saved attempts.
      const saved = retained && await window.graphit.load()
        .then(library => library.canvases.find(canvas => canvas.id === id)).catch(() => undefined)
      const known = new Set(doc.usageAttempts?.map(attempt => attempt.attemptId))
      const newAttempt = saved?.run && saved.run.dispatchId !== doc.run?.dispatchId &&
        (saved.run.buildDecisions || saved.usageAttempts?.some(attempt => !known.has(attempt.attemptId)))
      update(id, prev => {
        // No committed event means dispatch may have failed before saving local edits.
        const started = retained && (prev.progress !== retained || newAttempt)
        const current = started ? saved ?? prev : doc
        return finishRun({
          ...prev, graph: current.graph, run: current.run, progress: current.progress,
          usageAttempts: current.usageAttempts, activity: current.activity,
        }, doc.graph, true)
      })
      warn(message(e))
    } finally {
      active.current.delete(id)
    }
  }

  function stop(id: string) {
    const owner = active.current.get(id)
    if (!owner) return
    update(id, doc => ({ ...doc, stopping: true }))
    window.graphit.stop(id).catch(e => {
      if (active.current.get(id) !== owner) return
      update(id, doc => ({ ...doc, stopping: false }))
      warn(message(e))
    })
  }

  return {
    projects, documents, tabs, activeId, open, close, choose, choosing,
    prompts, error, warn, update, interact, changeGraph, changeComposer, review, run, stop,
  }
}

export type Workspace = ReturnType<typeof useWorkspace>
