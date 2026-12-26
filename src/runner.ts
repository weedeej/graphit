import { randomUUID } from 'node:crypto'
import { resolveMentions } from './canvas-mentions'
import { runNode, type Live } from './codex'
import type { CodexResponder } from './codex-request'
import { prepareRun } from './plan'
import type { ResolveProvider } from './providers'
import type { Activity, CanvasDoc, Graph, Mention, ModelSettings, Progress, RunMode, Step, UsageAttempt, UsageSnapshot } from './shared'

type Options = {
  resolveProvider?: ResolveProvider
  mode?: RunMode
  progress?: Progress[]
  onUsage?: (event: UsageAttempt) => void
  onActivity?: (event: Activity) => void
  mentionContext?: { projectId: string; canvases: CanvasDoc[]; live: (nodeId: string, mentions: Mention[]) => Live }
}

export function startUsage(nodeId: string, settings?: ModelSettings, emit?: (event: UsageAttempt) => void) {
  let attempt: UsageAttempt = {
    attemptId: randomUUID(), nodeId, status: 'running', model: settings?.model, provider: settings?.provider,
  }
  emit?.(attempt)
  return {
    update(snapshot: UsageSnapshot) {
      if (attempt.status !== 'running') return
      attempt = { ...attempt, ...snapshot }
      emit?.(attempt)
    },
    finish(status: Progress['status']) {
      attempt = { ...attempt, status }
      emit?.(attempt)
    },
  }
}

function nodeReferences(node: Step, context: Options['mentionContext']) {
  if (!node.mentions || !context) return
  const references = (['title', 'instruction'] as const).flatMap(field => {
    const mentions = node.mentions?.[field]
    if (!mentions?.length) return []
    return resolveMentions({ text: node[field], mentions }, context.canvases, context.projectId)
      .map(reference => ({ field, ...reference }))
  })
  if (references.length) return references
}

export async function runGraph(
  graph: Graph,
  workspace: string,
  emit: (event: Progress) => void,
  signal: AbortSignal,
  respond: CodexResponder,
  { mode = 'run', progress = [], onUsage, onActivity, mentionContext, resolveProvider }: Options = {},
): Promise<void> {
  const { tasks, order, parents, pending, retained } = prepareRun(graph, progress, mode)
  const userNodes = tasks.map(({ id, title }) => {
    const inputs = parents.get(id)
    return { id, title, parents: inputs ? [...inputs] : null }
  })
  const results = new Map(retained.map(event => [event.nodeId, event]))
  const ancestors = new Map<string, Set<string>>()
  for (const { id } of order) {
    const upstream = new Set(parents.get(id))
    for (const parent of parents.get(id)!) {
      for (const ancestor of ancestors.get(parent)!) upstream.add(ancestor)
    }
    ancestors.set(id, upstream)
  }

  // Siblings can reach their next tasks at different times. Include all peers
  // that could overlap, even if they have not yet reached the front of a branch.
  function peerStatus(id: string) {
    const event = results.get(id)
    if (event) return event.status
    if (typeof mode === 'object') return 'idle'
    return [...parents.get(id)!].every(p => results.get(p)?.status === 'completed') ? 'running' : 'waiting'
  }

  let failed = false
  async function execute(node: Step) {
    if (signal.aborted || failed) return
    const nodeId = node.id
    const upstream = ancestors.get(nodeId)!
    const inputs = parents.get(nodeId)!
    const otherUserNodes = userNodes.filter(step => step.id !== nodeId)
    const siblings: string[] = []
    const children: string[] = []
    for (const other of otherUserNodes) {
      if (other.parents?.some(parent => inputs.has(parent))) siblings.push(other.id)
      if (other.parents?.includes(nodeId)) children.push(other.id)
    }
    function handoff({ id, title }: Step) {
      return { id, title, direct: inputs.has(id), output: results.get(id)!.output }
    }
    const prompt = JSON.stringify({
      graph: graph.title,
      currentNode: { id: nodeId, title: node.title, instruction: node.instruction },
      graphPosition: { startId: order[0].id, parents: [...inputs], siblings, children },
      references: nodeReferences(node, mentionContext),
      otherUserNodes,
      parallelTasks: order.filter(({ id }) => id !== nodeId && !upstream.has(id) && !ancestors.get(id)!.has(nodeId))
        .map(({ id }) => ({ id, status: peerStatus(id) })),
      upstream: order.filter(step => inputs.has(step.id)).map(handoff),
    })
    emit({ nodeId, status: 'running' })
    const usage = startUsage(nodeId, node.modelSettings, onUsage)
    let event: Progress
    try {
      const live: Live = {
        ...mentionContext?.live(nodeId, [...(node.mentions?.title ?? []), ...(node.mentions?.instruction ?? [])]),
        ancestorOutput: upstream.size > inputs.size ? id => {
          if (!upstream.has(id) || results.get(id)?.status !== 'completed') {
            throw new Error('Only completed ancestors of this task are available.')
          }
          return handoff(order.find(step => step.id === id)!)
        } : undefined,
      }
      const result = await runNode(workspace, prompt, signal, respond,
        onActivity && (activity => onActivity({ ...activity, nodeId })), node.modelSettings, live, resolveProvider, usage.update)
      signal.throwIfAborted()
      event = { ...result, nodeId }
    } catch (error) {
      event = signal.aborted
        ? { nodeId, status: 'stopped' }
        : { nodeId, status: 'failed', output: error instanceof Error ? error.message : String(error) }
    }
    usage.finish(event.status)
    if (event.status !== 'completed') failed = true
    results.set(nodeId, event)
    emit(event)
  }

  // Each task waits only for its own inputs. A failed node prevents new work
  // without abandoning any in-flight sibling or its checkpoint.
  const jobs = new Map<string, Promise<void>>()
  for (const node of pending) {
    const inputs = [...parents.get(node.id)!].map(parent => jobs.get(parent))
    jobs.set(node.id, Promise.all(inputs).then(() => execute(node)).catch(error => {
      failed = true
      throw error
    }))
  }
  const settled = await Promise.allSettled(jobs.values())
  for (const job of settled) if (job.status === 'rejected') throw job.reason
}
