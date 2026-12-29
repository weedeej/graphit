import type { Draft } from './canvas-mentions'
import type { ContextLinks } from './node-context'
import { settledActivity } from './plan'
import type { ResultNote } from './result-evidence'
import {
  interruptedUsage, updateUsage, type Activity, type ChatProgress, type Library, type ModelSettings,
  type PromptRequest, type SteerTarget, type Timing, type UsageAttempt,
} from './shared'

export type ChatTurn = Timing & {
  usageAttempts?: UsageAttempt[]
  resultNotes?: ResultNote[]
  resultRevisions?: { root: string; head: string }[]
  text: string
  activity: Omit<Activity, 'nodeId'>[]
  steerId?: string
  reply: string
  status: 'waiting' | 'completed' | 'error'
}

export type LiveChat = {
  id: string
  projectId: string
  turns: ChatTurn[]
  submitted?: { draft: Draft; context?: ContextLinks }
  settings?: ModelSettings
}

export type DesktopSession = Library & {
  live?: {
    runs: { canvasId: string; dispatchId: string; stopping: boolean }[]
    prompts: PromptRequest[]
    steers: { target: SteerTarget; steerId: string }[]
    chats: LiveChat[]
  }
}

export function chatInstruction(draft: Draft) {
  return { instruction: draft.text, mentions: { instruction: draft.mentions } }
}

export function applyChatProgress(turn: ChatTurn, event: ChatProgress): ChatTurn {
  if (event.kind === 'timing') {
    const { kind, ...timing } = event
    if (timing.endedAt === undefined) return { ...turn, ...timing }
    return {
      ...turn, ...timing,
      activity: settledActivity(turn.activity, timing.endedAt),
      usageAttempts: interruptedUsage(turn.usageAttempts, timing.endedAt),
    }
  }
  if (event.kind === 'usage') {
    const { attempt } = event
    // A handoff can start another attempt before this message has its final reply.
    const activity = attempt.status === 'running' ? turn.activity
      : settledActivity(turn.activity, attempt.endedAt, item => item.attemptId === attempt.attemptId)
    return { ...turn, activity, usageAttempts: updateUsage(turn.usageAttempts, attempt) }
  }
  if (event.kind === 'answer') return { ...turn, reply: event.text }
  if (event.kind === 'commentary' && !event.text) {
    return { ...turn, activity: turn.activity.filter(item => item.id !== event.id) }
  }
  const row = turn.activity.findIndex(item => item.id === event.id)
  const activity = row < 0 ? [...turn.activity, event] : turn.activity.with(row, event)
  return { ...turn, activity }
}
