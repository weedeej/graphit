import { randomUUID } from 'node:crypto'
import type { NodeRuntime } from './build-needs'
import { runNode, type createChat, type Live } from './codex'
import { redact } from './codex-activity'
import type { CodexResponder } from './codex-request'
import { canHandoff, parseHandoff, validateHandoff } from './handoff'
import { settingsForStep, taskModelOptions, type TaskPreference } from './model-preferences'
import { selectedPins } from './node-context'
import type { ResolveProvider } from './providers'
import type { AppRestartRequest, RunState } from './run-state'
import type { Activity, ModelSettings, Progress, Step, UsageAttempt, UsageSnapshot, WorkHandoff } from './shared'
import { appRestartDirective, appRestartSignal, type AppRestartSignal, type RestartSteering } from './worker-restart'
import { reserveWrites } from './write-coordinator'

export type TaskCheckout = {
  resultRevisions?: (nodeId: string) => Promise<NonNullable<Progress['resultRevisions']>>
  verifyExperiment?: () => void
}

export const drainingForRestart = Symbol('Graphit app restart')

export type AppRestartHost = {
  run: () => RunState
  ready: (request: AppRestartRequest, conditionMet: boolean) => boolean
}

// Bind before waiting on parents, builds or writes. The live reader may later
// point at a new dispatch of the same node, including a retry in the same run.
export function bindAppRestart(host?: AppRestartHost) {
  if (!host) return
  const { canvasId, id: runId, dispatchId } = host.run()
  return {
    current() {
      const run = host.run()
      if (run?.canvasId === canvasId && run.id === runId && run.dispatchId === dispatchId &&
          run.status === 'running') return run
    },
    ready(nodeId: string, attemptId: string, conditionMet: boolean) {
      return host.ready({ canvasId, runId, dispatchId, nodeId, attemptId }, conditionMet)
    },
  }
}

type RestartDispatch = ReturnType<typeof bindAppRestart>

type Task = TaskCheckout & {
  node: Step
  workspace: string
  prompt: string | (() => string)
  signal: AbortSignal
  // Stop queued work on a run failure without cancelling active siblings.
  dispatch?: AbortController
  appRestart?: AppRestartHost | RestartDispatch
  chatRestart?: {
    steering: () => RestartSteering | undefined
    ready: (attemptId: string, conditionMet: boolean) => boolean
  }
  recheckBuildNeeds?: () => Promise<boolean>
  admitRuntime?: () => NodeRuntime | undefined | false
  respond: CodexResponder
  live?: Live
  resolveProvider?: ResolveProvider
  onActivity?: (event: Omit<Activity, 'nodeId'>) => void
  onUsage?: (attempt: UsageAttempt) => void
  checkpoint?: (event: Progress, attempt?: UsageAttempt) => void
  preferences?: TaskPreference[]
  resume?: WorkHandoff
  chat?: () => ReturnType<typeof createChat>
  stepContext?: () => object
}

function startUsage(nodeId: string, settings?: ModelSettings, emit?: Task['onUsage'], stepIndex?: number) {
  let attempt: UsageAttempt = {
    attemptId: randomUUID(), nodeId, status: 'running', model: settings?.model, provider: settings?.provider,
    ...(stepIndex !== undefined && { stepIndex }),
  }
  emit?.(attempt)
  return {
    attemptId: attempt.attemptId,
    update(snapshot: UsageSnapshot) {
      if (attempt.status !== 'running') return
      attempt = { ...attempt, ...snapshot }
      emit?.(attempt)
    },
    finish(status: Progress['status']) {
      attempt = { ...attempt, status }
      return attempt
    },
  }
}

type Reservation = Awaited<ReturnType<typeof reserveWrites>>

// Metadata is best-effort. A slow Git lookup must not keep a stopped task
// holding its write reservation or publish a late result over Stop.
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
  const restart = task.appRestart && 'current' in task.appRestart ? task.appRestart : bindAppRestart(task.appRestart)
  const nodeId = node.id
  const queued = dispatch ? AbortSignal.any([signal, dispatch.signal]) : signal
  let writes: Reservation | undefined
  try {
    try {
      writes = await reserveWrites(workspace, node.writeScope, queued, !!task.verifyExperiment)
      queued.throwIfAborted()
      writes.check()
    } catch (error) {
      // A cancelled waiter never started. Leave its previous checkpoint alone.
      if (queued.aborted) return { nodeId, status: 'stopped' }
      const event: Progress = { nodeId, status: 'failed', ...(resume && { handoff: resume }),
        output: error instanceof Error ? error.message : String(error) }
      checkpoint?.(event)
      return event
    }
    // A writer ahead of us may have changed the build inputs or live runtime.
    // Keep the previous checkpoint intact until admission is confirmed.
    if (writes.paths?.length && task.recheckBuildNeeds) {
      const ready = await task.recheckBuildNeeds()
      if (!ready || queued.aborted) return { nodeId, status: 'stopped' }
    }
    const runtime = task.admitRuntime?.()
    if (runtime === false || queued.aborted) return { nodeId, status: 'stopped' }
    return await executeTask(task, writes, restart, runtime)
  } catch (error) {
    // A checkpoint write may throw. Cancel waiters before releasing their paths.
    dispatch?.abort()
    throw error
  } finally {
    writes?.release()
  }
}

async function executeTask({
  node, workspace, prompt, signal, respond, live = {}, resolveProvider, onActivity, onUsage, checkpoint,
  preferences, resume, chat: openChat, chatRestart, stepContext, dispatch, resultRevisions, verifyExperiment, admitRuntime,
}: Task, writes: Reservation, restart: RestartDispatch, runtime?: NodeRuntime): Promise<Progress> {
  const { id: nodeId, title, instruction } = node
  // Pin the admitted worker for this node, including every fresh handoff thread.
  const run = runtime ? runtime.runNode.bind(runtime) : runNode
  const readPins = live.projectPins
  if (readPins && node.context?.excludedPins?.length) {
    live.projectPins = () => selectedPins(readPins(), node.context)
  }
  if (writes.paths) {
    live.writeScope = writes.paths
    live.checkWrite = writes.check
  }
  if (verifyExperiment) live.verifyExperiment = verifyExperiment
  let chat: ReturnType<typeof createChat> | undefined
  let pendingChat: { signal: AppRestartSignal; steering?: RestartSteering } | undefined
  const steering = () => [...(resume?.developerSteering ?? []), ...(live.developerSteering ?? [])]
  function publish(event: Progress, attempt?: UsageAttempt) {
    if (event.status === 'failed' && !writes.failed) dispatch?.abort()
    checkpoint?.(event, attempt)
    return event
  }
  function failed(error: unknown): Progress {
    return signal.aborted ? { nodeId, status: 'stopped' }
      : { nodeId, status: 'failed', output: error instanceof Error ? error.message : String(error) }
  }

  async function turn(input: Task['prompt'], settings: ModelSettings | undefined, usage: ReturnType<typeof startUsage>,
    hasMore: () => boolean) {
    let event: Progress
    let invokingWorker = false
    const { attemptId } = usage
    let active = true
    function appRestart() {
      if (!active || signal.aborted) return
      if (!restart) {
        // A new confirmed restart directive supersedes the temporary receipt,
        // including a withdrawal followed by another request in the same turn.
        const steering = chatRestart?.steering()
        if (pendingChat?.steering !== steering) pendingChat = undefined
        return pendingChat?.signal ?? appRestartDirective(node, steering)
      }
      const current = restart.current()
      const task = current?.nodes.find(n => n.nodeId === nodeId)
      if (!current || task?.status !== 'running' || task.attemptIds.at(-1) !== attemptId ||
          (typeof current.mode === 'object' && current.mode.retry !== nodeId)) return
      return appRestartSignal(node, current)
    }
    function ready(conditionMet: boolean) {
      const request = appRestart()
      if (!request || (request.state !== 'requested' && request.state !== 'conditional') ||
          conditionMet !== (request.state === 'conditional')) return false
      if (restart) return restart.ready(nodeId, attemptId, conditionMet)
      if (!chatRestart?.ready(attemptId, conditionMet)) return false
      pendingChat = {
        steering: chatRestart.steering(),
        signal: { state: 'pending', nodeId, attemptId, source: request.source },
      }
      return true
    }
    try {
      // Let other admitted peers register their running checkpoints before
      // taking the prompt's snapshot. Conflicting waiters remain waiting.
      if (typeof input === 'function') {
        await Promise.resolve()
        input = input()
      }
      signal.throwIfAborted()
      writes.check()
      verifyExperiment?.()
      if (!live.step) chat = openChat?.()
      // A retained Quick Chat session can serve a different attempt on every message.
      const scope = { nodeId, attemptId: usage.attemptId }
      live.respond = (method, params, requestSignal) => respond(method, params, requestSignal, scope)
      // Codex item IDs can repeat on each new thread, including within a single node.
      const activity: Task['onActivity'] = onActivity && (item =>
        onActivity({ ...item, id: usage.attemptId + ':' + item.id }))
      // Preserve live mention updates from confirmed steering while scoping
      // readiness to this attempt, even on a retained Quick Chat thread.
      const turnLive: Live = {
        ...live, get call() { return live.call }, appRestart,
        appRestartReady: restart || chatRestart ? ready : undefined,
      }
      const options = { ...taskModelOptions(node, settings, preferences), live: turnLive, onUsage: usage.update }
      invokingWorker = !!runtime
      event = chat && !live.step
        ? { nodeId, status: 'completed', output: await chat.send(input, options) }
        : { nodeId, ...await run(workspace, input, signal, respond, { ...options, onActivity: activity, resolveProvider }) }
      active = false
      invokingWorker = false
      // Keep handoff steps on the same reservation and record only the final
      // result's revision, before admitting another writer.
      if (resultRevisions && event.output && !signal.aborted && (event.status === 'failed' || !hasMore())) {
        if (event.status === 'failed' && !writes.failed) dispatch?.abort()
        const revisions = await captureRevisions(resultRevisions, nodeId, signal)
        if (revisions?.length) event.resultRevisions = revisions
      }
      signal.throwIfAborted()
      writes.check()
      verifyExperiment?.()
    } catch (error) {
      active = false
      // A lost worker interrupts only its dependents. Provider errors on a
      // healthy worker and failures in local checks still fail the task.
      const lostWorker = invokingWorker && !signal.aborted && !dispatch?.signal.aborted && admitRuntime?.() !== runtime
      event = lostWorker ? { nodeId, status: 'stopped' } : failed(error)
    }
    const attempt = usage.finish(event.status)
    // Quick Chat has no graph checkpoint to carry the final usage snapshot.
    if (!checkpoint) onUsage?.(attempt)
    return { event, attempt }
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
    const usage = startUsage(nodeId, node.modelSettings, onUsage)
    const { event: source, attempt } = await turn(prompt, node.modelSettings, usage, () => !!staged)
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
    checkpoint?.({ nodeId, status: 'running', handoff: snapshot() }, attempt)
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
    // The running handoff is already durable. Publishing a stop would cancel
    // the pending restart before the desktop can consume it.
    if (!signal.aborted && dispatch?.signal.reason === drainingForRestart) return result('running')
    if (signal.aborted || dispatch?.signal.aborted || admitRuntime?.() !== runtime) return publish(result('stopped'))
    try {
      writes.check()
    } catch (error) {
      return publish({ ...failed(error), handoff: snapshot() })
    }
    const settings = settingsForStep(node, focus, preferences)
    const messages = steering()
    const input = () => JSON.stringify({
      ...stepContext?.(),
      currentNode: { id: nodeId, title, instruction },
      step: { focus, summary: handoff.summary },
      developerSteering: messages.length ? messages : undefined,
    })
    const usage = startUsage(nodeId, settings, onUsage, index)
    const { attemptId } = usage
    const activity = { kind: 'tool' as const, id: attemptId, text: redact(focus) }
    onActivity?.({ ...activity, status: 'running' })
    handoff = { ...handoff, steps: handoff.steps.with(index, { focus, attemptId, status: 'running' }) }
    save()
    const { event, attempt } = await turn(input, settings, usage,
      () => handoff.steps.some((step, i) => i !== index && step.status !== 'completed'))
    const { output, additions } = event
    handoff = { ...handoff, steps: handoff.steps.with(index, { focus, attemptId, status: event.status, output, additions }) }
    onActivity?.(event.status === 'stopped' ? { ...activity, text: 'Stopped ' + activity.text }
      : { ...activity, status: event.status })
    if (!chat && output) onActivity?.({ kind: 'commentary', id: randomUUID(), text: redact(output) })
    if (event.status !== 'completed' || handoff.steps.every(step => step.status === 'completed')) {
      const final = result(event.status)
      if (event.resultRevisions) final.resultRevisions = event.resultRevisions
      return publish(final, attempt)
    }
    save(attempt)
  }
  return publish(result('completed'))
}
