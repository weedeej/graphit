import { randomUUID } from 'node:crypto'
import type { NodeRuntime } from './build-needs'
import { runNode, type createChat, type Live } from './codex'
import { redact } from './codex-activity'
import type { CodexResponder } from './codex-request'
import { canHandoff, parseHandoff, validateHandoff } from './handoff'
import { selectedPins } from './node-context'
import type { ResolveProvider } from './providers'
import type { Activity, ModelSettings, Progress, Step, UsageAttempt, UsageSnapshot, WorkHandoff } from './shared'
import { worktreeBoundary } from './worktree-boundary'

export type TaskCheckout = {
  resultRevisions?: (nodeId: string) => Promise<NonNullable<Progress['resultRevisions']>>
  verifyExperiment?: () => void
}

type Task = TaskCheckout & {
  node: Step
  settings?: ModelSettings
  workspace: string
  prompt: string | (() => string)
  signal: AbortSignal
  // Close admission on a run-level error.
  dispatch?: AbortController
  admitRuntime?: () => NodeRuntime | undefined | false
  respond: CodexResponder
  live?: Live
  resolveProvider?: ResolveProvider
  onActivity?: (event: Omit<Activity, 'nodeId'>, source?: 'codex') => void
  onUsage?: (attempt: UsageAttempt) => void
  checkpoint?: (event: Progress, attempt?: UsageAttempt) => void
  resume?: WorkHandoff
  chat?: () => ReturnType<typeof createChat>
  stepContext?: () => object
}

function startUsage(nodeId: string, settings?: ModelSettings, emit?: Task['onUsage'], stepIndex?: number) {
  const startedAt = Date.now()
  let attempt: UsageAttempt = {
    attemptId: randomUUID(), nodeId, startedAt, status: 'running', model: settings?.model, provider: settings?.provider,
    ...(stepIndex !== undefined && { stepIndex }),
  }
  emit?.(attempt)
  return {
    attemptId: attempt.attemptId, startedAt,
    update(snapshot: UsageSnapshot) {
      if (attempt.status !== 'running') return
      attempt = { ...attempt, ...snapshot }
      emit?.(attempt)
    },
    finish(status: Progress['status']) {
      attempt = { ...attempt, status, endedAt: Date.now() }
      return attempt
    },
  }
}

// Metadata is best-effort. A slow Git lookup must not publish a late result over Stop.
async function captureRevisions(read: NonNullable<Task['resultRevisions']>, nodeId: string, signal: AbortSignal) {
  let stop!: () => void
  const stopped = new Promise<undefined>(resolve => { stop = () => resolve(undefined) })
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await Promise.race([read(nodeId), stopped])
  } catch {
    return undefined
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

export async function runTask(task: Task): Promise<Progress> {
  const { workspace, node, dispatch, signal, resume, checkpoint } = task
  const nodeId = node.id
  if (signal.aborted || dispatch?.signal.aborted) return { nodeId, status: 'stopped' }
  const startedAt = Date.now()
  let worktree: ReturnType<typeof worktreeBoundary> | undefined
  try {
    if (task.verifyExperiment) {
      try {
        worktree = worktreeBoundary(workspace)
      } catch (error) {
        const event: Progress = { nodeId, status: 'failed', startedAt, endedAt: Date.now(), ...(resume && { handoff: resume }),
          output: error instanceof Error ? error.message : String(error) }
        checkpoint?.(event)
        return event
      }
    }
    const runtime = task.admitRuntime?.()
    if (runtime === false || signal.aborted || dispatch?.signal.aborted) return { nodeId, status: 'stopped' }
    return await executeTask(task, startedAt, worktree, runtime)
  } catch (error) {
    // A checkpoint write may throw. Prevent new dispatches in that run.
    dispatch?.abort()
    throw error
  }
}

async function executeTask(
  task: Task, startedAt: number, worktree: ReturnType<typeof worktreeBoundary> | undefined, runtime?: NodeRuntime,
): Promise<Progress> {
  const {
    node, workspace, prompt, signal, respond, live = {}, resolveProvider, onActivity, onUsage, checkpoint,
    resume, chat: openChat, stepContext, dispatch, resultRevisions, verifyExperiment, admitRuntime,
  } = task
  const { id: nodeId, title, instruction } = node
  // Graph resolution can explicitly select Codex defaults. Quick Chat supplies its choice on the node.
  const settings = 'settings' in task ? task.settings : node.modelSettings
  // Pin the admitted worker for this node, including every fresh handoff thread.
  const run = runtime ? runtime.runNode.bind(runtime) : runNode
  const readPins = live.projectPins
  if (readPins && node.context?.excludedPins?.length) {
    live.projectPins = () => selectedPins(readPins(), node.context)
  }
  if (worktree) live.checkWrite = worktree.check
  if (verifyExperiment) live.verifyExperiment = verifyExperiment
  let chat: ReturnType<typeof createChat> | undefined
  const steering = () => [...(resume?.developerSteering ?? []), ...(live.developerSteering ?? [])]
  function publish(event: Progress, attempt?: UsageAttempt) {
    // Handoffs span several turns, each with its own usage and tool interval.
    const progress = { ...event, startedAt, ...(event.status !== 'running' && { endedAt: attempt?.endedAt ?? Date.now() }) }
    if (checkpoint) checkpoint(progress, attempt)
    else if (attempt) onUsage?.(attempt)
    return progress
  }
  function failed(error: unknown): Progress {
    return signal.aborted ? { nodeId, status: 'stopped' }
      : { nodeId, status: 'failed', output: error instanceof Error ? error.message : String(error) }
  }

  async function turn(input: Task['prompt'], usage: ReturnType<typeof startUsage>, hasMore: () => boolean) {
    let event: Progress
    let invokingWorker = false
    try {
      // Let other admitted peers register their running checkpoints before
      // taking the prompt's snapshot.
      if (typeof input === 'function') {
        await Promise.resolve()
        input = input()
      }
      signal.throwIfAborted()
      worktree?.check()
      verifyExperiment?.()
      if (!live.step) chat = openChat?.()
      // A retained Quick Chat session can serve a different attempt on every message.
      const scope = { nodeId, attemptId: usage.attemptId }
      live.respond = (method, params, requestSignal) => respond(method, params, requestSignal, scope)
      // Codex item IDs can repeat on each new thread, including within a single node.
      const activity: Task['onActivity'] = onActivity && (item =>
        onActivity({ ...item, attemptId: usage.attemptId, id: usage.attemptId + ':' + item.id }, 'codex'))
      const options = { settings, live, onUsage: usage.update }
      invokingWorker = !!runtime
      event = chat && !live.step
        ? { nodeId, status: 'completed', output: await chat.send(input, { ...options, resolveProvider }) }
        : { nodeId, ...await run(workspace, input, signal, respond, { ...options, onActivity: activity, resolveProvider }) }
      invokingWorker = false
      // Record the revision of the final result, including a failed handoff step.
      if (resultRevisions && event.output && !signal.aborted && (event.status === 'failed' || !hasMore())) {
        const revisions = await captureRevisions(resultRevisions, nodeId, signal)
        if (revisions?.length) event.resultRevisions = revisions
      }
      signal.throwIfAborted()
      worktree?.check()
      verifyExperiment?.()
    } catch (error) {
      // A lost worker interrupts only its dependents. Provider errors on a
      // healthy worker and failures in local checks still fail the task.
      const lostWorker = invokingWorker && !signal.aborted && !dispatch?.signal.aborted && admitRuntime?.() !== runtime
      event = lostWorker ? { nodeId, status: 'stopped' } : failed(error)
    }
    return { event, attempt: usage.finish(event.status) }
  }

  let handoff: WorkHandoff
  if (resume) {
    try {
      validateHandoff(instruction, resume)
    } catch (error) {
      return publish(failed(error))
    }
    handoff = { ...resume, steps: resume.steps.map(step =>
      step.status === 'completed' ? step : { focus: step.focus, status: 'pending' }) }
    save()
  } else {
    publish({ nodeId, status: 'running' })
    let staged: WorkHandoff | undefined
    if (canHandoff(instruction)) {
      live.handoff = args => {
        if (staged) throw new Error('This task already handed off its remaining work.')
        staged = parseHandoff(instruction, args)
      }
    }
    const usage = startUsage(nodeId, settings, onUsage)
    const { event: source, attempt } = await turn(prompt, usage, () => !!staged)
    delete live.handoff
    if (!staged || source.status !== 'completed') return publish(source, attempt)
    chat?.close()
    handoff = { ...staged, output: source.output }
    if (source.additions?.length) handoff.additions = source.additions
    save(attempt)
  }

  function snapshot(): WorkHandoff {
    const messages = steering()
    return messages.length ? { ...handoff, developerSteering: messages.map(text => redact(text.trim())) } : handoff
  }
  function save(attempt?: UsageAttempt) {
    publish({ nodeId, status: 'running', handoff: snapshot() }, attempt)
  }
  function result(status: Progress['status']): Progress {
    const turns = [handoff, ...handoff.steps]
    const output = turns.map(item => item.output).filter(Boolean).join('\n\n')
    const additions = turns.flatMap(item => item.additions ?? [])
    return { nodeId, status, output, additions, handoff: snapshot() }
  }

  // The source thread is closed. Each step now owns this node's steering slot
  // in turn, sharing only confirmed user steering and live reference access.
  live.step = true
  for (const [index, { focus, status }] of handoff.steps.entries()) {
    if (status === 'completed') continue
    if (signal.aborted || dispatch?.signal.aborted || admitRuntime?.() !== runtime) return publish(result('stopped'))
    try {
      worktree?.check()
    } catch (error) {
      return publish({ ...failed(error), handoff: snapshot() })
    }
    const messages = steering()
    const input = () => JSON.stringify({
      ...stepContext?.(),
      currentNode: { id: nodeId, title, instruction },
      step: { focus, summary: handoff.summary },
      developerSteering: messages.length ? messages : undefined,
    })
    const usage = startUsage(nodeId, settings, onUsage, index)
    const { attemptId } = usage
    const activity = { kind: 'tool' as const, id: attemptId, attemptId, startedAt: usage.startedAt, text: redact(focus) }
    onActivity?.({ ...activity, status: 'running' })
    handoff = { ...handoff, steps: handoff.steps.with(index, { focus, attemptId, status: 'running' }) }
    save()
    const { event, attempt } = await turn(input, usage,
      () => handoff.steps.some((step, i) => i !== index && step.status !== 'completed'))
    const { output, additions } = event
    handoff = { ...handoff, steps: handoff.steps.with(index, { focus, attemptId, status: event.status, output, additions }) }
    onActivity?.({ ...activity, endedAt: attempt.endedAt, ...(event.status === 'stopped'
      ? { text: 'Stopped ' + activity.text } : { status: event.status }) })
    if (!chat && output) onActivity?.({ kind: 'commentary', id: randomUUID(), attemptId, text: redact(output) })
    if (event.status !== 'completed' || handoff.steps.every(step => step.status === 'completed')) {
      const final = result(event.status)
      if (event.resultRevisions) final.resultRevisions = event.resultRevisions
      return publish(final, attempt)
    }
    save(attempt)
  }
  return publish(result('completed'))
}
