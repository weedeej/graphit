import type { Draft } from './canvas-mentions'
import type { ContextLinks } from './node-context'
import type { ResultNote } from './result-evidence'
import {
  updateUsage, type Activity, type ChatProgress, type ChatRestartState, type Library, type ModelSettings,
  type PromptRequest, type SteerTarget, type UsageAttempt,
} from './shared'

export type ChatTurn = {
  usageAttempts?: UsageAttempt[]
  resultNotes?: ResultNote[]
  resultRevisions?: { root: string; head: string }[]
  text: string
  activity: Omit<Activity, 'nodeId'>[]
  steerId?: string
  restart?: ChatRestartState
  reply: string
  status: 'waiting' | 'completed' | 'error'
}

export type LiveChat = {
  id: string
  projectId: string
  turns: ChatTurn[]
  submitted?: { draft: Draft; context?: ContextLinks; restartApp?: boolean }
  settings?: ModelSettings
  defaults?: ModelSettings
  manual: boolean
  writeScope?: string[]
}

export type DesktopSession = Library & {
  live?: {
    runs: { canvasId: string; dispatchId: string; stopping: boolean }[]
    prompts: PromptRequest[]
    steers: { target: SteerTarget; steerId: string }[]
    chats: LiveChat[]
  }
}

export function chatInstruction(draft: Draft, restartApp?: boolean) {
  return { instruction: draft.text, mentions: { instruction: draft.mentions }, restartApp }
}

// Only the latest successful reply can trigger a restart on Close chat.
export function chatRestartPending(turn?: ChatTurn) {
  return turn?.status === 'completed' && !!turn.restart?.pending
}

export function applyChatProgress(turn: ChatTurn, event: ChatProgress): ChatTurn {
  if (event.kind === 'app-restart') return { ...turn, restart: event.restart }
  if (event.kind === 'usage') return { ...turn, usageAttempts: updateUsage(turn.usageAttempts, event.attempt) }
  if (event.kind === 'answer') return { ...turn, reply: event.text }
  if (event.kind === 'commentary' && !event.text) {
    return { ...turn, activity: turn.activity.filter(item => item.id !== event.id) }
  }
  const row = turn.activity.findIndex(item => item.id === event.id)
  const activity = row < 0 ? [...turn.activity, event] : turn.activity.with(row, event)
  return { ...turn, activity }
}
