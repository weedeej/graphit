import { createResponder, type CodexAnswer, type CodexResponder } from './codex-request'
import type { PromptRequest } from './shared'

type Source = { canvasId: string } | { chatId: string }
type Pending = { request: PromptRequest; finish: (answer: CodexAnswer | null) => void }

export class PromptRegistry {
  private nextId = 0
  private readonly pending = new Map<number, Pending>()

  constructor(private readonly publish: (requests: PromptRequest[]) => void) {}

  private update() {
    this.publish(Array.from(this.pending.values(), entry => entry.request))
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
      ))
      return respond(method, params, signal)
    }
  }

  private wait(request: PromptRequest, ended: AbortSignal) {
    return new Promise<CodexAnswer | null>(resolve => {
      if (ended.aborted) return resolve(null)
      const cancel = () => finish(null)
      const finish = (answer: CodexAnswer | null) => {
        ended.removeEventListener('abort', cancel)
        this.pending.delete(request.id)
        this.update()
        resolve(answer)
      }
      ended.addEventListener('abort', cancel)
      this.pending.set(request.id, { request, finish })
      this.update()
    })
  }

  answer(id: unknown, attemptId: unknown, answer: unknown) {
    if (typeof id !== 'number') return
    const current = this.pending.get(id)
    if (!current || current.request.attemptId !== attemptId) return
    if (answer !== null && (
      typeof answer !== 'object' || !('action' in answer) || !('values' in answer) ||
      !current.request.prompt.actions.some(action => action.id === answer.action) ||
      !answer.values || typeof answer.values !== 'object' || Object.getPrototypeOf(answer.values) !== Object.prototype ||
      !Object.values(answer.values).every(value => typeof value === 'string')
    )) throw new Error('Invalid Codex response.')
    current.finish(answer as CodexAnswer | null)
  }
}
