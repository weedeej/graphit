import { isDeepStrictEqual } from 'node:util'
import { nodeResultActivity, nodeResultLabel, type Chats } from './experiment'
import { ExternalTargetError, targetUnavailable } from './external-targets'
import { gitAccess, type GitAccess } from './git-access'
import { adoptGit, compareGit, type Adoption, type AdoptionReview, type Alternative, type GitComparison } from './git-compare'
import type { LibraryStore } from './library'
import { experimentGroups, sameExperimentGroup, type Activity, type Progress } from './shared'

type Result = {
  source: string
  output?: string
  status: Progress['status']
  checks: { text: string; status: NonNullable<Activity['status']> }[]
}

export type Comparison = GitComparison & { evidence: { id: string; results: Result[] }[] }

function identifier(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0')
}

function validAdoption(value: unknown): value is Adoption {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
      !Object.keys(value).every(key => ['revision', 'ids', 'apply'].includes(key))) return false
  const { revision, ids, apply } = value as Partial<Adoption>
  return identifier(revision) && (apply === undefined || identifier(apply)) &&
    Array.isArray(ids) && ids.length > 0 && new Set(ids).size === ids.length && [...ids].every(identifier)
}

export async function listExperimentGroups(store: LibraryStore, scope: GitAccess) {
  const access = gitAccess(store, scope)
  function read() {
    const projects = store.data.projects.filter(project => scope.includeProject(project.id))
    if (!projects.some(project => project.id === scope.projectId)) throw new ExternalTargetError(targetUnavailable)
    return experimentGroups(projects, scope.projectId)
      .filter(({ experiment }) => projects.some(project => project.id === experiment.projectId))
      .map(({ anchorId, experiment }) => ({ anchorId, projectId: experiment.projectId, root: experiment.checkout.root }))
  }
  const candidates = read()
  const groups = []
  for (const group of candidates) {
    if (await access.includeCheckout(group.root)) groups.push(group)
  }
  if (!access.current() || !isDeepStrictEqual(candidates, read())) throw new ExternalTargetError(targetUnavailable)
  return groups
}

// The caller selects a saved experiment. Its originating chat may already
// be closed, and the selected Git checkout can differ from the project folder.
async function group(store: LibraryStore, anchorId: unknown, scope?: GitAccess) {
  const access = scope && gitAccess(store, scope)
  function read() {
    if (scope && (anchorId !== scope.projectId || !access?.current())) throw new ExternalTargetError(targetUnavailable)
    const anchor = identifier(anchorId) && store.project(anchorId).experiment
    if (!anchor) throw new Error('Choose an experiment to compare.')
    if (scope && !scope.includeProject(anchor.projectId)) throw new ExternalTargetError(targetUnavailable)
    const source = store.projectFolder(anchor.projectId)
    const alternatives: Alternative[] = []
    for (const { id, folder, experiment } of store.data.projects) {
      if (sameExperimentGroup(anchor, experiment) && (!scope || scope.includeProject(id))) {
        alternatives.push({ id, folder, experiment })
      }
    }
    return { source, root: anchor.checkout.root, alternatives }
  }
  const snapshot = structuredClone(read())
  function recheck() {
    if (!isDeepStrictEqual(snapshot, read())) throw new Error('The experiments changed. Refresh the comparison.')
  }
  // A saved root identifies the destination but cannot grant access to it.
  if (access) {
    if (!await access.includeCheckout(snapshot.root)) throw new ExternalTargetError(targetUnavailable)
    recheck()
  }
  return { alternatives: snapshot.alternatives, recheck }
}

function checks(activity: Omit<Activity, 'nodeId'>[]): Result['checks'] {
  // Only the sanitized tool name and status were recorded. A completed
  // command is not proof that a test suite passed.
  return activity.flatMap(({ kind, text, status }) => {
    if (kind !== 'tool' || !text.trim()) return []
    if (status === 'failed' || (text.startsWith('Run ') && (status === 'completed' || status === 'running'))) {
      return [{ text, status }]
    }
    return []
  })
}

function resultsFor(store: LibraryStore, chats: Chats, id: string) {
  const results: Result[] = []
  const { canvases } = store.data
  for (const canvas of canvases) {
    if (canvas.projectId !== id) continue
    for (const { nodeId, output, status } of canvas.progress) {
      const node = canvas.graph.nodes.find(item => item.id === nodeId)
      if (!node || node.pending || node.rejected || node.additionOf !== undefined) continue
      results.push({ source: nodeResultLabel(canvas, node, canvases), output, status,
        checks: checks(nodeResultActivity(canvas, nodeId)) })
    }
  }
  for (const { transcript } of chats.values()) {
    if (transcript.projectId !== id) continue
    transcript.turns.forEach(({ status, reply, activity }, index) => {
      results.push({ source: 'Quick Chat · Turn ' + (index + 1), checks: checks(activity),
        status: status === 'error' ? 'failed' : status === 'waiting' ? 'running' : 'completed',
        ...(status !== 'waiting' && { output: reply }) })
    })
  }
  return results
}

export async function compareExperiments(store: LibraryStore, chats: Chats, anchorId: unknown, scope?: GitAccess): Promise<Comparison> {
  const { alternatives, recheck } = await group(store, anchorId, scope)
  const comparison = await compareGit(alternatives)
  recheck()
  const evidence = alternatives.map(({ id }) => ({ id, results: resultsFor(store, chats, id) }))
  return { ...comparison, evidence }
}

export async function adoptExperiments(store: LibraryStore, anchorId: unknown, request: unknown, scope?: GitAccess): Promise<AdoptionReview> {
  if (!validAdoption(request)) throw new Error('Invalid adoption request.')
  const { alternatives, recheck } = await group(store, anchorId, scope)
  return adoptGit(alternatives, request, recheck)
}
