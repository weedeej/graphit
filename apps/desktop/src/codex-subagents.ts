import { randomUUID } from 'node:crypto'
import { looksSensitive } from './project-pins'
import type { Activity, Subagent, SubagentState, Timing } from './shared'

export type AgentThread = {
  id: string
  parentThreadId?: string | null
  agentNickname?: string | null
  agentRole?: string | null
  source?: { subAgent?: { thread_spawn?: {
    parent_thread_id: string
    agent_path?: string | null
    agent_nickname?: string | null
    agent_role?: string | null
  } } }
}

// Deliberately exclude prompts and unclassified tool responses.
export type AgentEvent = {
  type: string
  tool?: string
  status?: string
  senderThreadId?: string
  receiverThreadIds?: string[]
  agentsStates?: Record<string, { status: string }>
  kind?: string
  agentThreadId?: string
  agentPath?: string
  startedAtMs?: number | null
  completedAtMs?: number | null
}

type TurnTimes = { startedAt?: number | null; completedAt?: number | null; durationMs?: number | null }

export type Agent = Timing & {
  id: string
  name: string
  state?: SubagentState
  resumed?: boolean
  streams: Set<string>
  notes: Map<string, string>
}

// A null name records explicit ownership by another thread tree. Older servers
// can omit lineage entirely, so absence alone must not discard edit evidence.
export type AgentNames = Map<string, string | null>

function agentName(value?: string | null) {
  if (typeof value !== 'string' || looksSensitive(value)) return
  const name = value.split('/').at(-1)?.trim()
  if (name && /^\p{L}+(?:[ _.\-]\p{L}+)*\d*$/u.test(name)) return name
}

const states = new Map<string, SubagentState>([
  ['started', 'running'], ['running', 'running'], ['pendingInit', 'running'], ['inProgress', 'running'],
  ['waiting', 'waiting'], ['blocked', 'blocked'], ['completed', 'completed'],
  ['failed', 'failed'], ['errored', 'failed'], ['notFound', 'failed'],
  ['interrupted', 'stopped'], ['shutdown', 'stopped'], ['stopped', 'stopped'],
])

const labels: Record<SubagentState, string> = {
  running: 'Started', waiting: 'Waiting for input', blocked: 'Blocked',
  completed: 'Completed', failed: 'Failed', stopped: 'Stopped',
}

function terminal(state?: SubagentState) {
  return state === 'completed' || state === 'failed' || state === 'stopped'
}

function time(value?: number | null, scale = 1) {
  if (typeof value === 'number' && value >= 0 && Number.isSafeInteger(value * scale)) return value * scale
}

// One registry per parent turn. A worker can be reported through both its own
// thread and the parent's lifecycle notifications, in either order.
export function subagents(publish: (event: Omit<Activity, 'nodeId'>) => void, names: AgentNames) {
  const agents = new Map<string, Agent>()

  function link(id: string, name?: string) {
    let agent = agents.get(id)
    if (!agent) {
      agent = { id: randomUUID(), name: names.get(id) ?? String(names.size + 1), notes: new Map(), streams: new Set() }
      agents.set(id, agent)
    }
    if (name && name !== id && name !== agent.name) {
      agent.name = name
      if (agent.state) lifecycle(agent)
    }
    names.set(id, agent.name)
    return agent
  }

  function thread(info: AgentThread, root: string) {
    const spawn = info.source?.subAgent?.thread_spawn
    const parent = info.parentThreadId ?? spawn?.parent_thread_id
    if (!parent || info.id === root) return
    if (parent !== root && !names.get(parent)) {
      names.set(info.id, null)
      return
    }
    link(info.id, agentName(info.agentNickname ?? spawn?.agent_nickname) ??
      agentName(spawn?.agent_path) ?? agentName(info.agentRole ?? spawn?.agent_role))
  }

  function metadata(agent: Agent): Subagent {
    if (!agent.state) update(agent, 'started')
    return { id: agent.id, name: agent.name, state: agent.state!,
      ...(agent.streams.size > 0 && { streaming: true }) }
  }

  function lifecycle(agent: Agent) {
    const subagent = metadata(agent)
    const { state } = subagent
    const status = !terminal(state) ? 'running' : state === 'failed' ? 'failed' : 'completed'
    publish({ id: agent.id, kind: 'tool', text: 'Subagent ' + agent.name + ' · ' + labels[state], status,
      subagent: { ...subagent, lifecycle: true },
      ...(agent.startedAt !== undefined && { startedAt: agent.startedAt }),
      ...(agent.endedAt !== undefined && { endedAt: agent.endedAt }) })
  }

  function update(agent: Agent, state?: string, turn?: TurnTimes, item?: AgentEvent) {
    const next = state && states.get(state)
    // A later wait or close must not obscure an outcome. The worker's own
    // completion can carry more precise status and timing than a parent report.
    if (!next || (terminal(agent.state) && !(turn && terminal(next)))) return
    const previous = agent.state
    const start = time(turn?.startedAt, 1000)
    if (!agent.resumed && start !== undefined) agent.startedAt = start
    if (item?.type === 'subAgentActivity') agent.startedAt ??= time(item.startedAtMs)
    if (!terminal(next)) {
      agent.startedAt ??= time(item?.startedAtMs) ?? Date.now()
    } else {
      // Turn timestamps are whole Unix seconds. The duration has higher precision.
      const duration = time(turn?.durationMs)
      const end = time(turn?.completedAt, 1000) ?? time(item?.completedAtMs) ?? agent.endedAt ?? Date.now()
      if (!agent.resumed && duration !== undefined && end >= duration) agent.startedAt ??= end - duration
      if (agent.startedAt !== undefined) {
        const from = start ?? (!agent.resumed ? agent.startedAt : undefined)
        const until = from !== undefined && duration !== undefined ? from + duration : end
        if (until >= agent.startedAt) agent.endedAt = until
      }
    }
    agent.state = next
    if (next !== 'running') agent.streams.clear()
    lifecycle(agent)
    if (next !== previous && (next === 'waiting' || next === 'blocked')) {
      // Retain the request in history without copying the form or the user's answer.
      publish({ id: randomUUID(), kind: 'commentary', text: 'Subagent ' + agent.name + ' · ' + labels[next],
        subagent: metadata(agent) })
    }
  }

  function question(agent: Agent, id: string) {
    // An asynchronous question is public activity but need not pause work.
    publish({ id, kind: 'commentary', text: 'Subagent ' + agent.name + ' · Requested input',
      subagent: metadata(agent) })
  }

  function resume(agent: Agent) {
    // Another turn of the same worker within this parent run.
    agent.state = undefined
    agent.endedAt = undefined
    agent.resumed = true
    agent.notes.clear()
  }

  function status(id: string, status: { type: string; activeFlags?: string[] }) {
    const agent = agents.get(id)
    if (!agent || terminal(agent.state)) return
    if (status.type === 'active') {
      const flags = status.activeFlags ?? []
      update(agent, flags.includes('waitingOnUserInput') ? 'waiting'
        : flags.includes('waitingOnApproval') ? 'blocked' : 'running')
    } else if (status.type === 'systemError') update(agent, 'failed')
  }

  function stream(agent: Agent, itemId: string, streaming: boolean) {
    if (!agent.state && streaming) update(agent, 'started')
    if (agent.state !== 'running') return
    const before = agent.streams.size > 0
    if (streaming) agent.streams.add(itemId)
    else agent.streams.delete(itemId)
    if (before !== (agent.streams.size > 0)) lifecycle(agent)
  }

  function observe(item: AgentEvent, itemId: string, source?: string, root?: string) {
    if (item.type === 'subAgentActivity') {
      const id = item.agentThreadId
      if (id && id !== root && id !== source && names.get(id) !== null) {
        update(link(id, agentName(item.agentPath)), item.kind, undefined, item)
      }
      return
    }
    if (item.type !== 'collabAgentToolCall' || (item.senderThreadId && item.senderThreadId !== source)) return
    const targets = new Set(Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [])
    for (const id of Object.keys(item.agentsStates ?? {})) targets.add(id)
    const starts = ['spawnAgent', 'resumeAgent', 'followupTask'].includes(item.tool ?? '')
    const failed = item.status === 'failed' || item.status === 'interrupted'
    if (item.tool === 'spawnAgent' && failed && !targets.size) {
      publish({ id: itemId, kind: 'tool', text: 'Subagent failed to start', status: 'failed' })
    }
    for (const id of targets) {
      if (!id || typeof id !== 'string' || id === root || id === source || names.get(id) === null) continue
      const agent = link(id)
      const state = item.agentsStates?.[id]?.status
      if (terminal(agent.state) && (item.tool === 'followupTask' || item.tool === 'resumeAgent') &&
          item.status === 'completed' && (!state || states.get(state) === 'running')) resume(agent)
      // A completed spawn call only confirms dispatch.
      if (starts && failed) update(agent, item.status, undefined, item)
      else if (!agent.state || (state && state !== 'running' && state !== 'pendingInit')) {
        update(agent, state ?? (starts ? 'started' : undefined), undefined, item)
      }
    }
  }

  function worker(id: string, linked: boolean, started: boolean) {
    const agent = linked || (started && names.has(id)) ? link(id) : agents.get(id)
    if (started && agent && terminal(agent.state)) resume(agent)
    return agent
  }

  function finish() {
    for (const agent of agents.values()) if (agent.state) update(agent, 'stopped')
  }

  return { worker, thread, update, observe, metadata, status, stream, finish, question }
}
