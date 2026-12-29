import type { Activity, Subagent, SubagentState, Timing } from './shared'

type Entry = Omit<Activity, 'nodeId'> & { nodeId?: string }
type LogEntry = Timing & Pick<Activity, 'id' | 'kind' | 'text' | 'status'> & Pick<Subagent, 'state'>

export type SubagentActivity = Timing & Pick<Subagent, 'id' | 'name' | 'state'> & {
  key: string
  nodeId?: string
  attemptId?: string
  label: string
  active: boolean
  streaming: boolean
  activity: LogEntry[]
}

const labels: Record<SubagentState, string> = {
  running: 'In progress', waiting: 'Waiting for input', blocked: 'Blocked',
  completed: 'Completed', failed: 'Failed', stopped: 'Stopped',
}

// Supply a clock only for live work. A settled record may have no observed end.
export function elapsedMs({ startedAt, endedAt }: Timing, liveNow?: number) {
  const end = endedAt ?? liveNow
  if (startedAt === undefined || !Number.isSafeInteger(startedAt) || startedAt < 0) return
  if (end === undefined || !Number.isSafeInteger(end) || end < startedAt) return
  return end - startedAt
}

export function subagentActive(state: SubagentState) {
  return state === 'running' || state === 'waiting' || state === 'blocked'
}

export function subagentKey({ nodeId, attemptId, subagent }: Entry) {
  if (subagent?.id) return JSON.stringify([nodeId, attemptId, subagent.id])
}

export function activityBody({ text, subagent }: Entry) {
  if (!subagent?.id || subagent.lifecycle) return text
  const prefix = 'Subagent ' + subagent.name + ' · '
  return text.startsWith(prefix) ? text.slice(prefix.length) : text
}

// Project one canvas or Quick Chat. Lifecycle rows can be replaced in place
// while the worker's later messages still describe an earlier state or name.
export function subagentActivity(rows: readonly Entry[]) {
  const agents = new Map<string, SubagentActivity>()
  const logs = new Map<string, LogEntry[]>()
  for (const row of rows) {
    const { nodeId, attemptId, subagent, startedAt, endedAt } = row
    const key = subagentKey(row)
    if (!key || !subagent) continue
    const activity = logs.get(key) ?? []
    logs.set(key, activity)
    const { id, name, state } = subagent
    if (subagent.lifecycle) {
      const active = subagentActive(state) && endedAt === undefined
      agents.set(key, {
        key, nodeId, attemptId, id, name, state, label: labels[state], startedAt, endedAt, active,
        streaming: active && state === 'running' && subagent.streaming === true, activity,
      })
    } else if (row.kind === 'tool' || row.kind === 'commentary') {
      const text = activityBody(row)
      if (text.trim()) activity.push({ id: row.id, kind: row.kind, text, state, status: row.status, startedAt, endedAt })
    }
  }
  return agents
}
