import { resolveMentions, stepReferences } from './canvas-mentions'
import type { Live } from './codex'
import type { CodexResponder } from './codex-request'
import type { TaskPreference } from './model-preferences'
import { prepareRun } from './plan'
import { boundProvider, type ResolveProvider } from './providers'
import type { Activity, CanvasDoc, Graph, Mention, Progress, RunMode, Step, UsageAttempt, WorkHandoff } from './shared'
import { runTask, type TaskCheckout } from './task-runner'

export { runTask }

type Options = TaskCheckout & {
  resolveProvider?: ResolveProvider
  mode?: RunMode
  progress?: Progress[]
  preferences?: TaskPreference[]
  onUsage?: (event: UsageAttempt) => void
  // Deliver terminal usage with its progress event so both can be committed together.
  atomicCheckpoints?: boolean
  onActivity?: (event: Activity) => void
  mentionContext?: { projectId: string; canvases: CanvasDoc[]; live: (nodeId: string, mentions: Mention[]) => Live }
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
  emit: (event: Progress, attempt?: UsageAttempt) => void,
  signal: AbortSignal,
  respond: CodexResponder,
  {
    mode = 'run', progress = [], onUsage, atomicCheckpoints, onActivity, mentionContext, resolveProvider, preferences,
    resultRevisions, verifyExperiment,
  }: Options = {},
): Promise<void> {
  const dispatch = new AbortController()
  function checkpoint(event: Progress, attempt?: UsageAttempt) {
    results.set(event.nodeId, event)
    if (atomicCheckpoints) return emit(event, attempt)
    if (attempt) onUsage?.(attempt)
    emit(event)
  }

  const { tasks, order, parents, pending, retained } = prepareRun(graph, progress, mode)
  const userNodes = tasks.map(({ id, title }) => {
    const inputs = parents.get(id)
    return { id, title, parents: inputs ? [...inputs] : null }
  })
  const results = new Map<string, Progress>()
  const resumable = new Map<string, WorkHandoff>()
  for (const event of retained) {
    if (mode === 'resume' && event.handoff && event.status !== 'completed') resumable.set(event.nodeId, event.handoff)
    else results.set(event.nodeId, event)
  }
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
    return 'waiting'
  }

  async function execute(node: Step) {
    const nodeId = node.id
    const upstream = ancestors.get(nodeId)!
    const inputs = parents.get(nodeId)!
    if (signal.aborted || dispatch.signal.aborted) return
    if ([...inputs].some(id => results.get(id)?.status !== 'completed')) return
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
    const graphPosition = { startId: order[0].id, parents: [...inputs], siblings, children }
    let references: ReturnType<typeof nodeReferences>
    const parallelTasks = () => order.filter(({ id }) => id !== nodeId && !upstream.has(id) && !ancestors.get(id)!.has(nodeId))
      .map(({ id }) => ({ id, status: peerStatus(id) }))
    const prompt = () => JSON.stringify({
      graph: graph.title,
      currentNode: { id: nodeId, title: node.title, instruction: node.instruction },
      resultEvidence: node.resultEvidence,
      graphPosition, references,
      otherUserNodes,
      parallelTasks: parallelTasks(),
      upstream: order.filter(step => inputs.has(step.id)).map(handoff),
    })
    const live = mentionContext?.live(nodeId, [...(node.mentions?.title ?? []), ...(node.mentions?.instruction ?? [])]) ?? {}
    function ancestorOutput(id: string) {
      if (!upstream.has(id) || results.get(id)?.status !== 'completed') {
        throw new Error('Only completed ancestors of this task are available.')
      }
      return handoff(order.find(step => step.id === id)!)
    }
    if (upstream.size > inputs.size) live.ancestorOutput = ancestorOutput
    const resume = resumable.get(nodeId)
    await runTask({
      node, workspace, prompt, signal, respond, live, onUsage, preferences, resume,
      resultRevisions, verifyExperiment,
      onActivity: onActivity && (activity => onActivity({ ...activity, nodeId })),
      resolveProvider: boundProvider(resolveProvider), dispatch,
      checkpoint: (event, attempt) => {
        // A queued writer may wait while its references change. Capture the
        // prompt inputs at the same dispatch checkpoint that records their key.
        if (event.status === 'running' && !results.has(nodeId)) references = nodeReferences(node, mentionContext)
        checkpoint(event, attempt)
      },
      stepContext() {
        // Keep large outputs and canvas snapshots out of every fresh prompt.
        // Steps can still look up completed parents and explicitly linked canvases.
        if (upstream.size) live.ancestorOutput = ancestorOutput
        return {
          graphPosition, parallelTasks: parallelTasks(), references: stepReferences(references),
          resultEvidence: node.resultEvidence,
        }
      },
    })
  }

  // Scope checks block dependent paths only. Other failures stop new dispatch
  // without abandoning any in-flight sibling or its checkpoint.
  const jobs = new Map<string, Promise<void>>()
  for (const node of pending) {
    const inputs = [...parents.get(node.id)!].map(parent => jobs.get(parent))
    jobs.set(node.id, Promise.all(inputs).then(() => execute(node)).catch(error => {
      dispatch.abort()
      throw error
    }))
  }
  const settled = await Promise.allSettled(jobs.values())
  for (const job of settled) if (job.status === 'rejected') throw job.reason
}
