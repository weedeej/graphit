import { createResponder, type CodexAnswer, type CodexPrompt, type CodexResponder } from './codex-request'
import { canPinField, copiesSensitiveValue, looksSensitive } from './project-pins'
import type { PendingDecision } from './run-state'
import type { PromptRequest, SteerTarget } from './shared'

type Source = { canvasId: string } | { chatId: string }
type Pending = { request: PromptRequest; kind: PendingDecision['kind']; finish: (answer: CodexAnswer | null) => void }
type LiveRequest = { id: number; attemptId: string; kind: PendingDecision['kind']; prompt?: CodexPrompt }
type SaveChoices = (request: PromptRequest, entries: { fieldIndex: number; draft: unknown }[]) => void

export function decisionKind(method: string): PendingDecision['kind'] {
  return method === 'item/tool/requestUserInput' ? 'input'
    : method === 'mcpServer/elicitation/request' ? 'elicitation' : 'approval'
}

export function sameTarget(target: SteerTarget, other: SteerTarget) {
  return 'chatId' in target ? 'chatId' in other && target.chatId === other.chatId
    : 'canvasId' in other && target.canvasId === other.canvasId && target.nodeId === other.nodeId
}

// A command, rule label, URL or form default may contain credentials. Publish only
// Graphit's fixed approval title and the fields of ordinary, nonprivate questions.
function externalPrompt({ kind, request: { prompt } }: Pending): CodexPrompt | undefined {
  const { title, fields, actions } = prompt
  if (kind === 'approval') return { title, actions: [] }
  if (kind !== 'input' || !fields?.length || fields.some(field => !canPinField(field) ||
    !field.id.trim() || field.id === '__proto__') || new Set(fields.map(field => field.id)).size !== fields.length) return
  return {
    title, actions,
    fields: fields.map(({ id, label, required, type, options, allowOther }) => ({
      id, label, required, type, allowOther: allowOther === true,
      options: options?.map(({ value, label, description }) => ({
        value, label, ...(typeof description === 'string' && !looksSensitive(description) && { description }),
      })),
    })),
  }
}

function choiceEntry(request: PromptRequest, answer: CodexAnswer, pin: unknown) {
  if (!pin || typeof pin !== 'object' || Object.keys(pin).length !== 3 ||
      !('kind' in pin) || !('scope' in pin) || !('fieldIndex' in pin) ||
      typeof pin.fieldIndex !== 'number' || !Number.isSafeInteger(pin.fieldIndex)) {
    throw new Error('Invalid choice pin.')
  }
  const { fieldIndex, kind, scope } = pin
  const fields = request.prompt.fields ?? []
  const field = fields[fieldIndex]
  if (!field || !canPinField(field) || fields.some(other => other !== field && other.id === field.id) ||
      !Object.hasOwn(answer.values, field.id)) throw new Error('This answer cannot be pinned.')
  const value = answer.values[field.id]
  if (!value.trim() || (field.type === 'select' && !field.allowOther &&
      !field.options?.some(option => option.value === value && option.label === value))) {
    throw new Error('Choose an answer to pin.')
  }
  // Use only the visible question and its submitted answer. Never copy the form,
  // option descriptions, or values supplied separately as part of the pin.
  const text = field.label.trim() + '\n' + value.trim()
  if (looksSensitive(value) || fields.some(other => {
    const answerValue = Object.hasOwn(answer.values, other.id) && answer.values[other.id].trim()
    return copiesSensitiveValue(other.label, text) || (answerValue && (
      (!canPinField(other) && text.includes(answerValue)) || copiesSensitiveValue(answerValue, text)
    ))
  })) throw new Error('Sensitive answers cannot be pinned.')
  return { fieldIndex, draft: { kind, scope, text } }
}

export class PromptRegistry {
  private nextId = 0
  private readonly pending = new Map<number, Pending>()

  constructor(
    private readonly publish: (requests: PromptRequest[], changed: PromptRequest, pending: boolean) => void,
    private readonly saveChoices?: SaveChoices,
  ) {}

  private update(changed: PromptRequest, pending: boolean) {
    this.publish(Array.from(this.pending.values(), entry => entry.request), changed, pending)
  }

  // Live IDs belong to the registry. Saved decision IDs are local to a dispatch.
  metadata(canvasId: string): PendingDecision[] {
    const requests: PendingDecision[] = []
    for (const { request, kind } of this.pending.values()) {
      if (request.canvasId !== canvasId) continue
      const { id, nodeId, attemptId } = request
      requests.push({ id, nodeId, attemptId, kind })
    }
    return requests
  }

  liveRequests(target: SteerTarget, attemptId: string): LiveRequest[] {
    const requests: LiveRequest[] = []
    for (const entry of this.pending.values()) {
      const { request, kind } = entry
      if (request.attemptId !== attemptId || !sameTarget(target, request)) continue
      const prompt = externalPrompt(entry)
      requests.push({ id: request.id, attemptId, kind, ...(prompt && { prompt }) })
    }
    return requests
  }

  responder(source: Source, owner: AbortSignal): CodexResponder {
    return async (method, params, signal, attempt) => {
      // Quick Chat can reuse this responder across turns. Bind each request to its own attempt.
      if (!attempt?.attemptId || !attempt.nodeId || ('chatId' in source && source.chatId !== attempt.nodeId)) {
        throw new Error('No matching attempt for this Codex request.')
      }
      const { nodeId, attemptId } = attempt
      const target = 'chatId' in source ? source : { canvasId: source.canvasId, nodeId }
      const respond = createResponder(prompt => this.wait(
        { id: ++this.nextId, ...target, attemptId, prompt }, AbortSignal.any([signal, owner]),
        decisionKind(method),
      ))
      return respond(method, params, signal)
    }
  }

  private wait(request: PromptRequest, ended: AbortSignal, kind: PendingDecision['kind']) {
    return new Promise<CodexAnswer | null>(resolve => {
      if (ended.aborted) return resolve(null)
      const cancel = () => finish(null)
      const finish = (answer: CodexAnswer | null) => {
        ended.removeEventListener('abort', cancel)
        this.pending.delete(request.id)
        this.update(request, false)
        resolve(answer)
      }
      ended.addEventListener('abort', cancel)
      this.pending.set(request.id, { request, kind, finish })
      this.update(request, true)
    })
  }

  // Only the worker's original request method establishes that this is a
  // question. An approval or elicitation cannot become one via its answer.
  answerQuestion(id: unknown, attemptId: unknown, answer: unknown, pins?: unknown) {
    const current = typeof id === 'number' && this.pending.get(id)
    if (current && current.request.attemptId === attemptId && current.kind !== 'input') {
      throw new Error('This request must be answered in Graphit.')
    }
    return this.answer(id, attemptId, answer, pins)
  }

  answer(id: unknown, attemptId: unknown, answer: unknown, pins?: unknown): SteerTarget | undefined {
    const current = typeof id === 'number' && this.pending.get(id)
    if (!current || current.request.attemptId !== attemptId) {
      if (pins !== undefined) throw new Error('This question is no longer active.')
      return
    }
    if (answer !== null && (
      typeof answer !== 'object' || !('action' in answer) || !('values' in answer) ||
      !current.request.prompt.actions.some(action => action.id === answer.action) ||
      !answer.values || typeof answer.values !== 'object' || Object.getPrototypeOf(answer.values) !== Object.prototype ||
      !Object.values(answer.values).every(value => typeof value === 'string')
    )) throw new Error('Invalid Codex response.')
    const response = answer as CodexAnswer | null
    if (current.kind === 'input' && response) {
      const fields = response.action === 'send' ? current.request.prompt.fields ?? [] : []
      const ids = new Set(fields.map(field => field.id))
      if (ids.size !== fields.length || Object.keys(response.values).some(id => !ids.has(id)) ||
        fields.some(field => field.required && (!Object.hasOwn(response.values, field.id) || !response.values[field.id].trim()))) {
        throw new Error('Answer each question using its field ID.')
      }
      if (fields.some(field => field.type === 'select' && !field.allowOther &&
        !field.options?.some(option => option.value === response.values[field.id])
      )) throw new Error('Choose one of the available answers.')
    }
    if (pins !== undefined) {
      if (current.request.chatId !== undefined || current.kind !== 'input' || response?.action !== 'send' ||
          !this.saveChoices || !Array.isArray(pins) || !pins.length) {
        throw new Error('This answer cannot be pinned.')
      }
      const entries = Array.from(pins, pin => choiceEntry(current.request, response, pin))
      if (new Set(entries.map(entry => entry.fieldIndex)).size !== entries.length) throw new Error('Duplicate choice pin.')
      // A failed validation or disk write leaves the prompt open for correction.
      this.saveChoices(current.request, entries)
    }
    current.finish(response)
    // Activity needs only the destination. Keep questions and answers out of the log.
    if (current.kind !== 'input' || response?.action !== 'send') return
    const { prompt, chatId, canvasId, nodeId } = current.request
    if (!prompt.fields?.some(({ id }) => Object.hasOwn(response.values, id) && response.values[id].trim())) return
    return chatId === undefined ? { canvasId, nodeId } : { chatId }
  }
}
