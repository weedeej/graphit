import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { LiveChat } from './background'
import { ExternalTargetError, targetUnavailable } from './external-targets'
import { gitAccess, type GitAccess } from './git-access'
import { gitChanges } from './git-changes'
import { createWorktree } from './git-worktree'
import type { LibraryStore } from './library'
import { startNodeId } from './plan'
import {
  canvasName, validResultOrigin, type BranchBase, type CanvasDoc, type ChatProgress, type ResultOrigin, type Step,
} from './shared'

export function completedEdits(event: ChatProgress) {
  if (event.kind !== 'tool' || event.status !== 'completed' || !Array.isArray(event.editedPaths)) return []
  return event.editedPaths.filter(path => typeof path === 'string' && isAbsolute(path) && !path.includes('\0'))
}

export function nodeResultActivity(canvas: CanvasDoc, nodeId: string) {
  // Activity survives retries. Tool IDs are prefixed with the dispatch and
  // attempt IDs. A handoff also includes its source and retained steps.
  const attempts = canvas.usageAttempts?.filter(item => item.nodeId === nodeId) ?? []
  const included = new Set<string>()
  const latest = attempts.at(-1)
  if (latest) included.add(latest.attemptId)
  const handoff = canvas.progress.find(item => item.nodeId === nodeId)?.handoff
  if (handoff) {
    const source = attempts.findLast(item => item.stepIndex === undefined)
    if (source) included.add(source.attemptId)
    for (const step of handoff.steps) if (step.attemptId) included.add(step.attemptId)
  }
  return canvas.activity.filter(item => item.nodeId === nodeId &&
    (!included.size || item.id.split(':', 2).some(id => included.has(id))))
}

export function nodeResultEdits(canvas: CanvasDoc, nodeId: string) {
  return nodeResultActivity(canvas, nodeId).flatMap(completedEdits)
}

export type Chats = ReadonlyMap<string, { transcript: LiveChat }>

export function nodeResultLabel(canvas: CanvasDoc, node: Step, canvases: CanvasDoc[]) {
  const name = node.title.trim() || (node.id === startNodeId(canvas.graph) ? 'Start Node' : 'Untitled node')
  return canvasName(canvas, canvases) + ' · ' + name
}

function resultSource(store: LibraryStore, chats: Chats, origin: ResultOrigin, output: string) {
  const changed = new Error('This result has changed. Open the result again.')
  if ('chatId' in origin) {
    const chat = chats.get(origin.chatId)?.transcript
    const turn = chat?.turns[origin.turn - 1]
    const latest = turn?.usageAttempts?.at(-1)
    if (!chat || chat.projectId !== origin.projectId || !turn || turn.status === 'waiting' ||
      turn.reply !== output || latest?.status === 'running' || latest?.attemptId !== origin.attemptId) throw changed
    return {
      projectId: chat.projectId, revisions: turn.resultRevisions, paths: turn.activity.flatMap(completedEdits),
      evidence: { source: 'Quick Chat · Turn ' + origin.turn, quote: turn.reply, ...(turn.status === 'error' && { failed: true }) },
    }
  }
  const canvas = store.canvas(origin.canvasId)
  const node = canvas.graph.nodes.find(item => item.id === origin.nodeId)
  const event = canvas.progress.find(item => item.nodeId === origin.nodeId)
  const latest = canvas.usageAttempts?.findLast(item => item.nodeId === origin.nodeId)
  if (!node || node.pending || node.rejected || node.additionOf !== undefined || !event || event.status === 'running' ||
    event.output !== output || latest?.status === 'running' || latest?.attemptId !== origin.attemptId) throw changed
  const source = nodeResultLabel(canvas, node, store.data.canvases)
  return {
    projectId: canvas.projectId, revisions: event.resultRevisions, paths: nodeResultEdits(canvas, node.id),
    evidence: { source, quote: event.output, ...(event.status === 'failed' && { failed: true }) },
  }
}

export function resultBranch(store: LibraryStore, chats: Chats, target: unknown, output: unknown, scope?: GitAccess) {
  if (!validResultOrigin(target) || typeof output !== 'string' || !output.trim()) throw new Error('Invalid result source.')
  const origin = target
  const access = scope && gitAccess(store, scope)
  const read = () => {
    if (scope && (!access?.current() ||
      ('chatId' in origin ? origin.projectId : store.canvas(origin.canvasId).projectId) !== scope.projectId)) {
      throw new ExternalTargetError(targetUnavailable)
    }
    return resultSource(store, chats, origin, output)
  }
  const result = read()
  const { projectId, paths, revisions, evidence } = result
  const folder = store.projectFolder(projectId)
  const isolated = !!store.project(projectId).experiment
  function recheck() {
    if (!isDeepStrictEqual(read(), result) || store.projectFolder(projectId) !== folder) {
      throw new Error('This result has changed. Open the result again.')
    }
  }
  async function bases(): Promise<BranchBase[]> {
    const workspace = access ? { folder, includeCheckout: access.includeCheckout } : folder
    const repos = await gitChanges(workspace, isolated ? [] : paths)
    recheck()
    return repos.map(repo => {
      const saved = revisions?.find(entry => entry.root === repo.root)
      return { repo, revision: saved?.head ?? repo.head, recorded: !!saved }
    })
  }
  async function create(parent: string, requested: unknown, branch: unknown, instruction: unknown) {
    // The worktree will belong to a new project, outside any list of existing IDs.
    function authorizeCreation() {
      if (scope && (!scope.allProjects() || !access?.current())) throw new ExternalTargetError(targetUnavailable)
    }
    authorizeCreation()
    if (typeof instruction !== 'string' || !instruction.trim()) throw new Error('Enter instructions for this branch.')
    if (typeof branch !== 'string' || !branch.trim()) throw new Error('Enter a new branch name.')
    // Accept only a selection that is still available for this exact result.
    // Never run Git in a directory or on a revision supplied by the caller.
    const base = (await bases()).find(candidate => isDeepStrictEqual(candidate, requested))
    if (!base?.revision) throw new Error('The checkout or its changes have changed. Review the experiment again.')
    const { folder, checkout } = await createWorktree(parent, base.repo, base.revision, branch, recheck, authorizeCreation)
    try {
      authorizeCreation()
      return await store.addExperimentWithSelection(folder, { checkout, origin, projectId }, instruction, evidence,
        scope && (id => scope.allProjects() && access!.current() && scope.includeProject(id)))
    } catch (error) {
      throw new Error('Could not save the experiment. The worktree is at ' + folder + '. ' +
        (error instanceof Error ? error.message : String(error)))
    }
  }
  return { origin, bases, create }
}
