import type { LibraryStore } from './library'
import { copiesSensitiveValue, validNodePinSource } from './project-pins'
import type { PromptRequest } from './shared'

export function pinResult(store: LibraryStore, projectId: unknown, origin: unknown, output: unknown, draft: unknown) {
  if (!validNodePinSource(origin) || 'requestId' in origin || 'fieldIndex' in origin ||
      typeof output !== 'string' || !output.trim()) throw new Error('Invalid result source.')
  const canvas = store.canvas(origin.canvasId)
  const event = canvas.progress.find(event => event.nodeId === origin.nodeId)
  const latest = canvas.usageAttempts?.findLast(attempt => attempt.nodeId === origin.nodeId)
  if (canvas.projectId !== projectId || !event || event.status === 'running' || event.output !== output ||
      latest?.status === 'running' || latest?.attemptId !== origin.attemptId) {
    throw new Error('This result has changed. Select the passage again.')
  }
  if (draft && typeof draft === 'object' && 'text' in draft && typeof draft.text === 'string' &&
      copiesSensitiveValue(output, draft.text)) throw new Error('Sensitive values cannot be pinned.')
  store.createPin(projectId, origin, draft)
}

export function pinChoices(store: LibraryStore, request: PromptRequest, entries: { fieldIndex: number; draft: unknown }[]) {
  if (request.chatId !== undefined) throw new Error('This answer cannot be pinned.')
  const { id: requestId, attemptId, canvasId, nodeId } = request
  const canvas = store.canvas(canvasId)
  const latest = canvas.usageAttempts?.findLast(attempt => attempt.nodeId === nodeId)
  if (latest?.status !== 'running' || latest.attemptId !== attemptId) throw new Error('This question is no longer active.')
  store.createPins(canvas.projectId, entries.map(({ fieldIndex, draft }) =>
    ({ source: { canvasId, nodeId, requestId, attemptId, fieldIndex }, draft })))
}
