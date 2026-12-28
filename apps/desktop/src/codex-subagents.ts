import { randomUUID } from 'node:crypto'
import { looksSensitive } from './project-pins'
import type { Activity } from './shared'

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
}

export type Agent = {
  id: string
  name: string
  state?: Activity['status']
  notes: Map<string, string>
}

// A null name records explicit ownership by another thread tree. Older servers
// can omit lineage entirely, so absence alone must not discard edit evidence.
export type AgentNames = Map<string, string | null>

function agentName(value?: string | null) {
  if (typeof value !== 'string' || looksSensitive(value)) return
  const name = value.split('/').at(-1)?.trim()
  if (name && /^\p{L}+(?:[_.-]\p{L}+)*\d*$/u.test(name)) return name
}

const states = new Map<string, [Activity['status'], string]>([
  ['started', ['running', 'Started']],
  ['running', ['running', 'Started']],
  ['pendingInit', ['running', 'Started']],
  ['completed', ['completed', 'Completed']],
  ['failed', ['failed', 'Failed']],
  ['errored', ['failed', 'Failed']],
  ['interrupted', ['failed', 'Interrupted']],
  ['notFound', ['failed', 'Unavailable']],
  ['shutdown', ['completed', 'Stopped']],
])

// One registry per parent turn. A worker can be reported through both its own
// thread and the parent's lifecycle notifications, in either order.
export function subagents(publish: (event: Omit<Activity, 'nodeId'>) => void, names: AgentNames) {
  const agents = new Map<string, Agent>()

  function link(id: string, name?: string) {
    let agent = agents.get(id)
    if (!agent) {
      agent = { id: randomUUID(), name: names.get(id) ?? String(names.size + 1), notes: new Map() }
      agents.set(id, agent)
    }
    if (name && name !== id && !Array.from(names.values()).includes(name)) {
      agent.name = name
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

  function update(agent: Agent, state?: string) {
    // A later wait or close can repeat or obscure the outcome.
    const next = state && states.get(state)
    if (!next || (agent.state && agent.state !== 'running')) return
    const [status, text] = next
    agent.state = status
    publish({ id: agent.id, kind: 'tool', text: 'Subagent ' + agent.name + ' · ' + text, status })
  }

  function observe(item: AgentEvent, itemId: string, source?: string, root?: string) {
    if (item.type === 'subAgentActivity') {
      const id = item.agentThreadId
      if (id && id !== root && id !== source && names.get(id) !== null) {
        update(link(id, agentName(item.agentPath)), item.kind)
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
      // A completed spawn call only confirms dispatch.
      if (starts && failed) update(agent, item.status)
      else update(agent, state ?? (starts ? 'started' : undefined))
    }
  }

  function worker(id: string, linked: boolean, started: boolean) {
    const agent = linked || (started && names.has(id)) ? link(id) : agents.get(id)
    if (started && agent?.state && agent.state !== 'running') {
      agents.delete(id)
      return link(id)
    }
    return agent
  }

  return { worker, thread, update, observe }
}
