import { useCallback, useEffect, useRef, useState } from 'react'
import type { Selection } from './canvas'
import type { ComposerState } from './chat-composer'
import { activityAfterEdit, progressAfterEdit, progressForRun, settledActivity } from './plan'
import {
  type CanvasDoc, type Graph, type Library, type Progress, type PromptRequest, type RunMode,
} from './shared'

// Keep drafts and acknowledged messages with the attempt when switching nodes or tabs.
export type NodeProgress = Progress & {
  steerId?: string
  composer?: ComposerState
  guidance?: string[]
}

export type Document = Omit<CanvasDoc, 'progress'> & {
  progress: NodeProgress[]
  past: Graph[]
  future: Graph[]
  selection: Selection
  showActivity: boolean
  busy: boolean
  stopping: boolean
  unread: Set<string>
}

function openDocument(canvas: CanvasDoc): Document {
  return {
    ...canvas, past: [], future: [], selection: null, showActivity: false,
    busy: false, stopping: false, unread: new Set(),
  }
}

export function message(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}

export function useWorkspace(initial: Library) {
  const [projects, setProjects] = useState(initial.projects)
  const [documents, setDocuments] = useState(() => initial.canvases.map(openDocument))
  const [navigation, navigate] = useState({ tabs: initial.tabs, activeId: initial.activeId })
  const [choosing, setChoosing] = useState(false)
  const [request, setRequest] = useState<PromptRequest | null>(null)
  const [error, warn] = useState('')
  const { tabs, activeId } = navigation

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

  async function choose(projectId?: string) {
    if (choosing) return
    setChoosing(true)
    try {
      const result = projectId
        ? { project: undefined, canvas: await window.graphit.newCanvas(projectId) }
        : await window.graphit.chooseWorkspace()
      if (!result) return
      const { project, canvas } = result
      if (project) setProjects(prev => prev.some(p => p.id === project.id) ? prev : [...prev, project])
      const lastInteractedAt = canvas.lastInteractedAt ?? Date.now()
      if (documents.some(doc => doc.id === canvas.id)) update(canvas.id, doc => ({ ...doc, lastInteractedAt }))
      else setDocuments(prev => [...prev, openDocument({ ...canvas, lastInteractedAt })])
      open(canvas.id)
      warn('')
      return canvas.id
    } catch (e) {
      warn(message(e))
    } finally {
      setChoosing(false)
    }
  }

  useEffect(() => window.graphit.onPrompt?.(prompt => {
    if (prompt?.canvasId) open(prompt.canvasId)
    setRequest(prompt)
  }), [open])

  useEffect(() => window.graphit.onProgress((event, id, graph) => {
    update(id, doc => {
      const previous = doc.progress.find(p => p.nodeId === event.nodeId)
      const result = event.status === 'running' ? event : {
        ...event, steerId: previous?.steerId, guidance: previous?.guidance,
        composer: previous?.composer?.error ? previous.composer : undefined,
      }
      const progress = [...doc.progress.filter(p => p.nodeId !== event.nodeId), result]
      if (!graph) return { ...doc, progress }
      return { ...doc, graph, progress, past: [...doc.past, doc.graph], future: [] }
    })
  }), [update])

  useEffect(() => window.graphit.onSteerReady?.((target, steerId) => {
    if (!('canvasId' in target)) return
    update(target.canvasId, doc => ({
      ...doc, progress: doc.progress.map(p => p.nodeId === target.nodeId && p.status === 'running'
        ? { ...p, steerId } : p),
    }))
  }), [update])

  function changeComposer(id: string, turn: NodeProgress, composer: ComposerState, accepted?: string) {
    update(id, doc => ({
      ...doc, progress: doc.progress.map(p => {
        if (p.nodeId !== turn.nodeId || p.steerId !== turn.steerId) return p
        const guidance = accepted ? [...(p.guidance ?? []), accepted] : p.guidance
        return { ...p, guidance, composer: p.status === 'running' || composer.error ? composer : undefined }
      }),
    }))
  }

  useEffect(() => window.graphit.onActivity?.((event, id) => {
    update(id, doc => {
      const index = doc.activity.findLastIndex(item => item.nodeId === event.nodeId && item.id === event.id)
      const activity = index < 0 ? [...doc.activity, event] : doc.activity.with(index, event)
      return { ...doc, activity }
    })
  }), [update])

  function changeGraph(doc: Document, graph: Graph, history: Pick<Document, 'past' | 'future'>) {
    if (doc.busy) return
    const progress = progressAfterEdit(doc.graph, graph, doc.progress)
    const lastInteractedAt = Date.now()
    update(doc.id, prev => ({
      ...prev, ...history, graph, progress, activity: activityAfterEdit(graph, prev.activity), lastInteractedAt,
    }))
    warn('')
    window.graphit.save(graph, doc.id).catch(e => warn('Could not save the canvas. ' + message(e)))
  }

  async function run(doc: Document, mode: RunMode) {
    if (doc.busy) return
    const { id, graph } = doc
    const before = new Set(graph.nodes.map(node => node.id))
    try {
      const progress = progressForRun(graph, doc.progress, mode)
      update(id, prev => ({
        ...prev, progress, selection: null, showActivity: true, busy: true, stopping: false,
      }))
      warn('')
      await window.graphit.run(graph, id, mode)
      update(id, prev => {
        const unread = new Set(prev.unread)
        if (prev.progress.every(event => event.status === 'completed')) {
          for (const node of prev.graph.nodes) {
            if (node.additionOf && !before.has(node.id)) unread.add(node.id)
          }
        }
        return {
          ...prev, unread, busy: false, stopping: false, activity: settledActivity(prev.activity),
          showActivity: prev.showActivity && !!prev.activity.length,
        }
      })
    } catch (e) {
      update(id, prev => ({
        ...prev, busy: false, stopping: false, showActivity: false,
        progress: doc.progress, activity: settledActivity(prev.activity),
      }))
      warn(message(e))
    }
  }

  function stop(id: string) {
    update(id, doc => ({ ...doc, stopping: true }))
    window.graphit.stop(id).catch(e => {
      update(id, doc => ({ ...doc, stopping: false }))
      warn(message(e))
    })
  }

  return {
    projects, documents, tabs, activeId, open, close, choose, choosing,
    request, error, warn, update, interact, changeGraph, changeComposer, run, stop,
  }
}

export type Workspace = ReturnType<typeof useWorkspace>
