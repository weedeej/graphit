import { randomUUID } from 'node:crypto'
import { runNode, type createChat, type Live } from './codex'
import { redact } from './codex-activity'
import type { CodexResponder } from './codex-request'
import { canHandoff, parseHandoff, validateHandoff } from './handoff'
import { settingsForStep, type TaskPreference } from './model-preferences'
import type { ResolveProvider } from './providers'
import type { Activity, ModelSettings, Progress, Step, UsageAttempt, UsageSnapshot, WorkHandoff } from './shared'

type Task = {
  node: Step
  workspace: string
  prompt: string
  signal: AbortSignal
  respond: CodexResponder
  live?: Live
  resolveProvider?: ResolveProvider
  onActivity?: (event: Omit<Activity, 'nodeId'>) => void
  onUsage?: (attempt: UsageAttempt) => void
  checkpoint?: (event: Progress, attempt?: UsageAttempt) => void
  preferences?: TaskPreference[]
  resume?: WorkHandoff
  chat?: ReturnType<typeof createChat>
  stepContext?: () => object
  blocked?: () => boolean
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

export async function runTask({
  node, workspace, prompt, signal, respond, live = {}, resolveProvider, onActivity, onUsage, checkpoint,
  preferences, resume, chat, stepContext, blocked,
}: Task): Promise<Progress> {
  const { id: nodeId, title, instruction } = node
  const steering = () => [...(resume?.developerSteering ?? []), ...(live.developerSteering ?? [])]
  function publish(event: Progress, attempt?: UsageAttempt) {
    checkpoint?.(event, attempt)
    return event
  }
  function failed(error: unknown): Progress {
    return signal.aborted ? { nodeId, status: 'stopped' }
      : { nodeId, status: 'failed', output: error instanceof Error ? error.message : String(error) }
  }

  async function turn(input: string, settings: ModelSettings | undefined, usage: ReturnType<typeof startUsage>) {
    let event: Progress
    try {
      signal.throwIfAborted()
      // A retained Quick Chat session can serve a different attempt on every message.
      const scope = { nodeId, attemptId: usage.attemptId }
      live.respond = (method, params, requestSignal) => respond(method, params, requestSignal, scope)
      // Codex item IDs can repeat on each new thread, including within a single node.
      const activity: Task['onActivity'] = onActivity && (item =>
        onActivity({ ...item, id: usage.attemptId + ':' + item.id }))
      event = chat && !live.step
        ? { nodeId, status: 'completed', output: await chat.send(input, settings, live, usage.update) }
        : { nodeId, ...await runNode(workspace, input, signal, respond, activity, settings, live, resolveProvider, usage.update) }
      signal.throwIfAborted()
    } catch (error) {
      event = failed(error)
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
    let staged: WorkHandoff | undefined
    if (canHandoff(instruction)) {
      live.handoff = args => {
        if (staged) throw new Error('This task already handed off its remaining work.')
        staged = parseHandoff(instruction, args)
      }
    }
    const usage = startUsage(nodeId, node.modelSettings, onUsage)
    const { event: source, attempt } = await turn(prompt, node.modelSettings, usage)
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
    if (signal.aborted || blocked?.()) return publish(result('stopped'))
    const settings = settingsForStep(node, focus, preferences)
    const messages = steering()
    const input = JSON.stringify({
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
    const { event, attempt } = await turn(input, settings, usage)
    const { output, additions } = event
    handoff = { ...handoff, steps: handoff.steps.with(index, { focus, attemptId, status: event.status, output, additions }) }
    onActivity?.(event.status === 'stopped' ? { ...activity, text: 'Stopped ' + activity.text }
      : { ...activity, status: event.status })
    if (!chat && output) onActivity?.({ kind: 'commentary', id: randomUUID(), text: redact(output) })
    if (event.status !== 'completed' || handoff.steps.every(step => step.status === 'completed')) {
      return publish(result(event.status), attempt)
    }
    save(attempt)
  }
  return publish(result('completed'))
}
