import { relative } from 'node:path'
import { agentBuildDecisions } from './agent-build-decisions'
import { BuildNeeds, type BuildBackend, type BuildDecision } from './build-needs'
import { stepReferences, type ResolvedReference } from './canvas-mentions'
import type { Live } from './codex'
import { redact } from './codex-activity'
import type { CodexResponder } from './codex-request'
import { nodeReferences, sendsOutput } from './node-context'
import { completedOutput, prepareRun, upstreamOf } from './plan'
import { looksSensitive } from './project-pins'
import { boundProvider, type ResolveProvider } from './providers'
import type { Activity, CanvasDoc, Graph, Mention, Progress, RunMode, Step, UsageAttempt, WorkHandoff } from './shared'
import { bindAppRestart, drainingForRestart, runTask, type AppRestartHost, type TaskCheckout } from './task-runner'

export { runTask }

function peerText(text: string) {
  const visible = redact(text)
  return looksSensitive(visible) ? '[redacted]' : visible
}

type Options = TaskCheckout & {
  buildBackend?: BuildBackend
  onBuildDecisions?: (decisions: BuildDecision[]) => void
  resolveProvider?: ResolveProvider
  mode?: RunMode
  continuingRetry?: boolean
  appRestart?: AppRestartHost
  progress?: Progress[]
  onUsage?: (event: UsageAttempt) => void
  // Deliver terminal usage with its progress event so both can be committed together.
  atomicCheckpoints?: boolean
  onActivity?: (event: Activity) => void
  mentionContext?: {
    projectId: string
    canvasId: string
    canvases: CanvasDoc[]
    live: (nodeId: string, mentions: Mention[]) => Live
  }
}

export async function runGraph(
  graph: Graph,
  workspace: string,
  emit: (event: Progress, attempt?: UsageAttempt) => void,
  signal: AbortSignal,
  respond: CodexResponder,
  {
    mode = 'run', progress = [], onUsage, atomicCheckpoints, onActivity, mentionContext, resolveProvider,
    resultRevisions, verifyExperiment, buildBackend, onBuildDecisions, appRestart, continuingRetry,
  }: Options = {},
): Promise<void> {
  // A run-level error cancels build work too. A desktop restart only closes
  // admission so a replacement runtime already starting can finish verification.
  const fatal = new AbortController()
  const drain = new AbortController()
  const dispatch = {
    signal: AbortSignal.any([fatal.signal, drain.signal]),
    abort: () => fatal.abort(),
  }
  const restart = bindAppRestart(appRestart)
  // Resume retries a failed desktop replacement before any more workers
  // or dependency builds can run in this process.
  if (restart?.current()?.appRestarts?.some(record => record.state === 'pending')) return
  const { tasks, order, parents, pending, retained, outputs } = prepareRun(graph, progress, mode, continuingRetry)
  function checkpoint(event: Progress, attempt?: UsageAttempt) {
    if (atomicCheckpoints) emit(event, attempt)
    else {
      if (attempt) onUsage?.(attempt)
      emit(event)
    }
    // Only a successful checkpoint can release a child. Retained and live
    // results share the same output map for readiness and prompt delivery.
    results.set(event.nodeId, event)
    const output = completedOutput(event)
    if (!output) return
    outputs.set(event.nodeId, output)
    // Only final success can stop admission. A handed-off task must finish
    // all its own steps. Its peers can pause at their next saved handoff.
    if (restart?.current()?.appRestarts?.some(record =>
      record.state === 'pending' && record.nodeId === event.nodeId)) {
      drain.abort(drainingForRestart)
    }
  }

  const userNodes = tasks.map(({ id, title }) => {
    const inputs = parents.get(id)
    return { id, title: peerText(title), parents: inputs ? [...inputs] : null }
  })
  const results = new Map<string, Progress>()
  const resumable = new Map<string, WorkHandoff>()
  for (const event of retained) {
    const continuing = mode === 'resume' || (continuingRetry && typeof mode === 'object' && mode.retry === event.nodeId)
    if (continuing && event.handoff && event.status !== 'completed') resumable.set(event.nodeId, event.handoff)
    else results.set(event.nodeId, event)
  }
  let decisions: readonly BuildDecision[] = []
  function publishBuildDecisions(next: BuildDecision[]) {
    decisions = next
    onBuildDecisions?.(next)
  }
  const needs = pending.some(node => node.needs?.length)
    ? new BuildNeeds(graph, pending, outputs, AbortSignal.any([signal, fatal.signal]), buildBackend, publishBuildDecisions)
    : undefined
  const ancestors = upstreamOf(order, parents)

  const assignments = order.map(({ id, title, instruction }) => ({
    id, title: peerText(title), instruction: peerText(instruction),
  }))
  // Track only this run's public commentary and confirmed edits. Logs can also
  // contain earlier attempts, private guidance, prompt replies and step outputs.
  const commentary = new Map<string, string>()
  const edited = new Map<string, Set<string>>()
  function peerProgress(assignment: Pick<Step, 'id' | 'title' | 'instruction'>) {
    const { id } = assignment
    const event = results.get(id)
    const focus = event?.handoff?.steps.find(step => step.status === 'running')?.focus
    const latest = commentary.get(id)
    const paths = edited.get(id)
    return {
      ...assignment,
      status: event?.status ?? (typeof mode === 'object' ? 'idle' : 'waiting'),
      focus: focus && peerText(focus),
      commentary: latest && peerText(latest),
      editedPaths: paths && [...paths],
    }
  }

  async function execute(node: Step) {
    const nodeId = node.id
    const upstream = ancestors.get(nodeId)!
    const inputs = parents.get(nodeId)!
    if (signal.aborted || dispatch.signal.aborted) return
    if ([...inputs].some(id => !outputs.has(id))) return
    if (needs && node.needs?.length && (!(await needs.ready(nodeId)) || signal.aborted || dispatch.signal.aborted)) return
    const admitRuntime = needs && node.needs?.some(need => need.kind === 'runtime') ? () => needs.admit(nodeId) : undefined
    const otherUserNodes = userNodes.filter(step => step.id !== nodeId)
    const siblings: string[] = []
    const children: string[] = []
    for (const other of otherUserNodes) {
      if (other.parents?.some(parent => inputs.has(parent))) siblings.push(other.id)
      if (other.parents?.includes(nodeId)) children.push(other.id)
    }
    function included(id: string) {
      return upstream.has(id) && sendsOutput(node.context, id, inputs.has(id))
    }
    function upstreamResult({ id, title }: Step) {
      return { id, title, direct: inputs.has(id), output: outputs.get(id)! }
    }
    // Keep reference metadata, but send selected outputs only in upstream.
    // Fresh steps have no upstream list and still need their full node references.
    function promptReference(ref: ResolvedReference) {
      if (ref.id !== mentionContext?.canvasId) return ref
      if ('node' in ref) {
        return included(ref.node.id) ? { ...ref, node: { ...ref.node, output: undefined } } : ref
      }
      const progress = ref.progress.map(item => included(item.nodeId) ? { ...item, output: undefined } : item)
      return { ...ref, progress }
    }
    const graphPosition = { startId: order[0].id, parents: [...inputs], siblings, children }
    const resultEvidence = node.context?.excludeEvidence ? undefined : node.resultEvidence
    let references: ReturnType<typeof nodeReferences> | undefined
    // A sibling can advance while another branch is still running. Include
    // reachable peers along both branches, never ancestors or descendants.
    const peers = assignments.filter(({ id }) => id !== nodeId && !upstream.has(id) && !ancestors.get(id)!.has(nodeId))
    const parallelTasks = () => peers.map(peerProgress)
    // Snapshot selection never changes live access from explicit mentions.
    const live = mentionContext?.live(nodeId, [...(node.mentions?.title ?? []), ...(node.mentions?.instruction ?? [])]) ?? {}
    if (peers.length) live.parallelTasks = parallelTasks
    const readBuildDecisions = () => agentBuildDecisions(decisions, nodeId)
    if (readBuildDecisions().length) live.buildDecisions = readBuildDecisions
    const prompt = () => JSON.stringify({
      graph: graph.title,
      currentNode: { id: nodeId, title: node.title, instruction: node.instruction },
      resultEvidence, graphPosition, references: references?.map(promptReference),
      buildDecisions: live.buildDecisions?.(),
      otherUserNodes,
      parallelTasks: parallelTasks(),
      upstream: order.filter(({ id }) => included(id)).map(upstreamResult),
    })
    function ancestorOutput(id: string) {
      if (!upstream.has(id) || !outputs.has(id)) {
        throw new Error('Only completed ancestors of this task are available.')
      }
      return upstreamResult(order.find(step => step.id === id)!)
    }
    if (upstream.size > inputs.size) live.ancestorOutput = ancestorOutput
    const resume = resumable.get(nodeId)
    await runTask({
      node, workspace, prompt, signal, respond, live, onUsage, resume,
      admitRuntime, appRestart: restart,
      resultRevisions, verifyExperiment,
      onActivity(activity, source) {
        if (source === 'codex' && peers.length) {
          if (activity.kind === 'commentary') commentary.set(nodeId, activity.text)
          if (activity.kind === 'tool' && activity.status === 'completed' && activity.editedPaths?.length) {
            const paths = edited.get(nodeId) ?? new Set<string>()
            for (const path of activity.editedPaths) paths.add(peerText(relative(workspace, path)))
            edited.set(nodeId, paths)
          }
        }
        onActivity?.({ ...activity, nodeId })
      },
      resolveProvider: boundProvider(resolveProvider), dispatch,
      checkpoint: (event, attempt) => {
        // Capture prompt inputs at the dispatch checkpoint that records their key.
        if (event.status === 'running' && !results.has(nodeId) && mentionContext) {
          const selected = nodeReferences(node, mentionContext.canvases, mentionContext.projectId)
          if (selected.length) references = selected
        }
        checkpoint(event, attempt)
      },
      stepContext() {
        // Keep large outputs and canvas snapshots out of every fresh prompt.
        // Steps can still look up completed parents and explicitly mentioned canvases.
        if (upstream.size) live.ancestorOutput = ancestorOutput
        return {
          graphPosition, parallelTasks: parallelTasks(), references: stepReferences(references),
          buildDecisions: live.buildDecisions?.(),
          resultEvidence,
        }
      },
    })
  }

  // A failed task settles its job without publishing an output. Each
  // child checks all its parents, so only dependent paths stay blocked.
  try {
    if (needs) await needs.start()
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
  } finally {
    needs?.dispose()
  }
}
