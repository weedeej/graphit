import { win32 } from 'node:path'
import type { DesktopSession } from './background'
import { startNodeId } from './plan'
import { canvasName, hasPending, type CanvasDoc } from './shared'

type ProjectTarget = { projectId: string }
type CanvasTarget = ProjectTarget & { canvasId: string }
type NodeTarget = CanvasTarget & { nodeId: string }
type ChatTarget = ProjectTarget & { chatId: string }
export type ExternalTarget = ProjectTarget | CanvasTarget | NodeTarget | ChatTarget

export class ExternalTargetError extends Error {}
export const targetUnavailable = 'Target unavailable. Refresh the target list and check the IDs for this project.'

function validId(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

// Parse before asking for a session so the caller can check the project scope first.
export function parseExternalTarget(input: unknown): ExternalTarget {
  if (input && typeof input === 'object' && Object.getPrototypeOf(input) === Object.prototype) {
    const { projectId, canvasId, nodeId, chatId } = input as Record<string, unknown>
    const keys = Reflect.ownKeys(input)
    if (keys.includes('projectId') && validId(projectId)) {
      if (keys.length === 1) return { projectId }
      if (keys.length === 2 && keys.includes('chatId') && validId(chatId)) return { projectId, chatId }
      if (keys.includes('canvasId') && validId(canvasId)) {
        if (keys.length === 2) return { projectId, canvasId }
        if (keys.length === 3 && keys.includes('nodeId') && validId(nodeId)) return { projectId, canvasId, nodeId }
      }
    }
  }
  throw new ExternalTargetError(
    'Supply projectId alone or with canvasId, canvasId and nodeId, or chatId. Each ID must be a nonblank string.',
  )
}

// Canvas and chat IDs must be unique across the profile, even when only one
// project is visible. Node IDs need only be unique within their own canvas.
function uniqueIds<T extends { id: string }>(items: T[]) {
  const seen = new Set<string>()
  const ambiguous = new Set<string>()
  for (const { id } of items) {
    if (seen.has(id)) ambiguous.add(id)
    seen.add(id)
  }
  return items.filter(({ id }) => validId(id) && !ambiguous.has(id))
}

export function externalProjects(session: DesktopSession, includeProject: (projectId: string) => boolean) {
  return uniqueIds(session.projects)
    .filter(project => includeProject(project.id))
    .map(({ id, folder, experiment }) => ({
      projectId: id, name: experiment?.checkout.branch || win32.basename(folder) || folder, folder,
      ...(experiment && { branch: experiment.checkout.branch }),
    }))
}

// Scope a single snapshot before reading a graph or passing a canvas ID to a command.
export function externalProject(session: DesktopSession, projectId: string) {
  const [project] = externalProjects(session, id => id === projectId)
  if (!project) throw new ExternalTargetError(targetUnavailable)
  const docs = uniqueIds(session.canvases).filter(doc => doc.projectId === projectId)
  function summary(doc: CanvasDoc) {
    return {
      projectId, canvasId: doc.id, name: canvasName(doc, docs), title: doc.graph.title,
      completed: !!doc.completed, pending: hasPending(doc.graph),
      ...(doc.lastInteractedAt !== undefined && { lastInteractedAt: doc.lastInteractedAt }),
    }
  }
  return {
    project,
    canvases: () => docs.map(summary),
    canvas(canvasId: string) {
      const doc = docs.find(doc => doc.id === canvasId)
      if (!doc) throw new ExternalTargetError(targetUnavailable)
      return { ...summary(doc), graph: doc.graph, groups: doc.groups ?? [] }
    },
  }
}

export function externalTargets(session: DesktopSession, includeProject: (projectId: string) => boolean) {
  const projects = externalProjects(session, includeProject).map(({ projectId, name }) => ({ projectId, name }))
  const visible = new Set(projects.map(project => project.projectId))
  const docs = uniqueIds(session.canvases).filter(doc => visible.has(doc.projectId))
  const canvases = docs.map(doc => ({
    projectId: doc.projectId, canvasId: doc.id, name: canvasName(doc, docs),
  }))
  const nodes = docs.flatMap(({ id: canvasId, projectId, graph }) => {
    const steps = uniqueIds(graph.nodes)
    if (steps.length !== graph.nodes.length) return []
    const start = startNodeId(graph)
    return steps.map(({ id, title }) => ({
      projectId, canvasId, nodeId: id, name: title.trim() || (id === start ? 'Start Node' : 'Untitled node'),
    }))
  })
  const chats = uniqueIds(session.live?.chats ?? [])
    .filter(chat => visible.has(chat.projectId))
    .map(({ id, projectId }) => ({ projectId, chatId: id }))
  return { projects, canvases, nodes, chats }
}

export function resolveExternalTarget(session: DesktopSession, input: unknown) {
  const target = parseExternalTarget(input)
  const scope = externalTargets(session, id => id === target.projectId)
  const match = 'chatId' in target ? scope.chats.find(chat => chat.chatId === target.chatId)
    : 'nodeId' in target ? scope.nodes.find(node => node.canvasId === target.canvasId && node.nodeId === target.nodeId)
    : 'canvasId' in target ? scope.canvases.find(doc => doc.canvasId === target.canvasId)
    : scope.projects.find(project => project.projectId === target.projectId)
  if (!match) throw new ExternalTargetError(targetUnavailable)
  return match
}
