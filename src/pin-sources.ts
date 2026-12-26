import { createHash } from 'node:crypto'
import type { LibraryStore } from './library'
import { copiesSensitiveValue, validPinSource, type PinOrigin } from './project-pins'
import type { PromptRequest, UsageAttempt } from './shared'

function digest(output: string) {
  return createHash('sha256').update(output, 'utf16le').digest('hex')
}

type Turn = { attemptId?: string; running?: boolean; digest?: string }

export class PinSources {
  // Match the visible chat history across provider resets, including failed turns.
  // Only a completed reply has a fingerprint. No transcript is kept here.
  private readonly chats = new Map<string, { projectId: string; turns: Turn[] }>()

  beginTurn(chatId: string, projectId: string) {
    let chat = this.chats.get(chatId)
    chat ??= { projectId, turns: [] }
    if (chat.projectId !== projectId) throw new Error('This message does not belong to the open chat.')
    const turn: Turn = {}
    chat.turns.push(turn)
    this.chats.set(chatId, chat)
    return {
      usage(attempt: UsageAttempt) {
        turn.attemptId = attempt.attemptId
        turn.running = attempt.status === 'running'
      },
      complete(output: string) {
        turn.digest = digest(output)
      },
    }
  }

  closeChat(chatId?: string) {
    if (chatId === undefined) this.chats.clear()
    else this.chats.delete(chatId)
  }

  pinResult(store: LibraryStore, projectId: unknown, origin: unknown, output: unknown, draft: unknown) {
    if (!validPinSource(origin) || 'requestId' in origin || 'fieldIndex' in origin ||
        typeof output !== 'string' || !output.trim()) throw new Error('Invalid result source.')
    const changed = new Error('This result has changed. Select the passage again.')
    if ('chatId' in origin) {
      const chat = this.chats.get(origin.chatId)
      const turn = chat?.turns[origin.turn - 1]
      if (!chat || chat.projectId !== projectId || !turn?.digest || turn.running ||
          turn.attemptId !== origin.attemptId || turn.digest !== digest(output)) throw changed
    } else {
      const canvas = store.canvas(origin.canvasId)
      const event = canvas.progress.find(event => event.nodeId === origin.nodeId)
      const latest = canvas.usageAttempts?.findLast(attempt => attempt.nodeId === origin.nodeId)
      if (canvas.projectId !== projectId || !event || event.status === 'running' || event.output !== output ||
          latest?.status === 'running' || latest?.attemptId !== origin.attemptId) throw changed
    }
    if (draft && typeof draft === 'object' && 'text' in draft && typeof draft.text === 'string' &&
        copiesSensitiveValue(output, draft.text)) throw new Error('Sensitive values cannot be pinned.')
    store.createPin(projectId, origin, draft)
  }

  pinChoices(store: LibraryStore, request: PromptRequest, entries: { fieldIndex: number; draft: unknown }[]) {
    const { id: requestId, attemptId, chatId, canvasId, nodeId } = request
    const save = (projectId: string, origin: PinOrigin) => store.createPins(projectId, entries.map(({ fieldIndex, draft }) =>
      ({ source: { ...origin, requestId, attemptId, fieldIndex }, draft })))
    const stale = new Error('This question is no longer active.')
    if (chatId !== undefined) {
      const chat = this.chats.get(chatId)
      const current = chat?.turns.at(-1)
      if (!chat || !current?.running || current.attemptId !== attemptId) throw stale
      save(chat.projectId, { chatId, turn: chat.turns.length })
    } else {
      const canvas = store.canvas(canvasId)
      const latest = canvas.usageAttempts?.findLast(attempt => attempt.nodeId === nodeId)
      if (latest?.status !== 'running' || latest.attemptId !== attemptId) throw stale
      save(canvas.projectId, { canvasId, nodeId })
    }
  }
}
