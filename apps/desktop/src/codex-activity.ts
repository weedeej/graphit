import { randomUUID } from 'node:crypto'
import { basename, isAbsolute, parse, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { subagents, type Agent, type AgentEvent, type AgentNames, type AgentThread } from './codex-subagents'
import { fileEvidence, type GitEvidence } from './git-evidence'
import { looksSensitive } from './project-pins'
import type { Activity, ChatProgress, Timing } from './shared'

type Entry = Omit<Activity, 'nodeId'>
type Change = { path: string; diff?: string; kind?: { type: string; move_path?: string | null; movePath?: string | null } }
type Item = AgentEvent & {
  id: string
  text?: string
  phase?: string | null
  delivery?: string
  questions?: unknown[] | null
  durationMs?: number | null
  moderation?: { moderated?: boolean; display?: { mode: string } | null } | null
  command?: string
  commandActions?: { type: string; path?: string }[]
  exitCode?: number | null
  changes?: Change[]
  action?: { type: string }
  server?: string
  namespace?: string
}
type Notification = {
  thread?: AgentThread
  threadId?: string
  item?: Item
  itemId?: string
  delta?: string
  changes?: Change[]
  status?: { type: string; activeFlags?: string[] }
  turn?: { items?: Item[]; status?: string; rootTurnId?: string; startedAt?: number | null
    completedAt?: number | null; durationMs?: number | null }
}
type Source = { cwd?: string; workerTurn?: string; rootThread?: string; rootTurn?: string }

export function visibleMessage(item: Item) {
  const display = item.moderation?.display
  return !item.moderation?.moderated && (!display || display.mode === 'show')
}

export function redact(text: string) {
  const sensitive = /(?:\b[\w-]*(?:password|token|api[_-]?key|secret|authorization|cookie)["']?\s*[:=]\s*|\bbearer\s+|\bsk-)[^\n]*/gi
  return text.replace(sensitive, '[redacted]')
}

// The worker, handoff checkpoints and replayed chat history must agree on
// attribution, while activity displays the sender separately from the text.
export function steeringText({ text, connectionId }: Pick<Entry, 'text' | 'connectionId'>) {
  return connectionId ? 'Graphit user guidance via MCP connection ' + JSON.stringify(redact(connectionId)) + '.\n' + text : text
}

export function steerActivity(text: string, sender?: string, connectionId?: string): Entry {
  const event: Entry = { id: randomUUID(), kind: 'steer', text: redact(text.trim()) }
  if (sender) event.sender = redact(sender)
  if (connectionId) event.connectionId = redact(connectionId)
  return event
}

// Shell arguments, queries, tool results and file contents may contain private data.
// Prefer the CLI's parsed action and otherwise show only the command name.
function commandName(item: Item) {
  const action = item.commandActions?.[0]
  if (action?.type === 'read' && action.path) return 'Read ' + basename(action.path)
  if (action?.type === 'listFiles') return 'List files'
  if (action?.type === 'search') return 'Search files'
  const command = item.command?.trim().replace(
    /^["']?(?:[^"']*[\\/])?(?:pwsh|powershell|bash|zsh|sh)(?:\.exe)?["']?\s+-(?:command|lc|c)\s+["']?/i, '',
  )
  const executable = command?.match(/^([a-z][\w.-]*)(?:\s|$)/i)?.[1]
  if (!executable) return 'Run shell command'
  const operation = command?.match(/^(?:git|npm|pnpm|yarn)\s+(?:status|diff|show|log|test|run|install|build|lint)\b/i)
  return 'Run ' + (operation?.[0] ?? executable)
}

function fileEdits(changes?: Change[]) {
  if (!Array.isArray(changes)) return 'Edit files'
  return changes.filter(change => typeof change?.path === 'string').map(({ path, kind }) => {
    const verb = kind?.type === 'add' ? 'Add' : kind?.type === 'delete' ? 'Delete' : 'Edit'
    return verb + ' ' + basename(path)
  }).join(', ') || 'Edit files'
}

function agentEdit(changes: Change[]) {
  const safe = changes.filter(change => {
    if (typeof change?.path !== 'string' || /[\p{Cc}\p{Cf}]/u.test(change.path)) return false
    const name = basename(change.path)
    return name.trim() && name !== '.' && name !== '..' && !looksSensitive(name) && redact(name) === name
  })
  if (safe.length) return fileEdits(safe)
}

function editPath(file: unknown, cwd?: string) {
  if (typeof file !== 'string' || !file || /[\p{Cc}\p{Cf}]/u.test(file) || looksSensitive(file) || redact(file) !== file) return
  // Never resolve against Graphit's process directory or a drive's implicit cwd.
  if (parse(file).root && !isAbsolute(file)) return
  if (cwd && isAbsolute(cwd) && (sep !== '\\' || parse(cwd).root.length > 1)) return resolve(cwd, file)
  if (isAbsolute(file) && (sep !== '\\' || parse(file).root.length > 1)) return resolve(file)
}

function toolName(item: Item) {
  switch (item.type) {
    case 'commandExecution': return commandName(item)
    case 'fileChange': return fileEdits(item.changes)
    case 'mcpToolCall':
    case 'dynamicToolCall': return [item.server ?? item.namespace, item.tool].filter(Boolean).join(' · ')
    case 'webSearch':
      if (item.action?.type === 'openPage') return 'Open web page'
      return item.action?.type === 'findInPage' ? 'Find on page' : 'Search the web'
    case 'imageView': return 'View image'
    case 'imageGeneration': return 'Generate image'
    case 'sleep': return 'Wait'
  }
}

function milliseconds(value?: number | null) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

// Prefer reported tool times. Some providers only send live start and end
// events, others send just a summary with no usable timing at all.
function toolTiming(item: Item, previous: Entry | undefined, running: boolean): Timing {
  let startedAt = milliseconds(item.startedAtMs) ?? previous?.startedAt
  if (running) return { startedAt: startedAt ?? Date.now() }
  const duration = milliseconds(item.durationMs)
  let endedAt = milliseconds(item.completedAtMs)
  if (duration !== undefined) {
    if (endedAt !== undefined && milliseconds(item.startedAtMs) === undefined) startedAt = endedAt - duration
    if (startedAt !== undefined) endedAt ??= startedAt + duration
    else {
      endedAt ??= previous?.endedAt ?? Date.now()
      startedAt = endedAt - duration
    }
  }
  if (startedAt === undefined || startedAt < 0) return {}
  endedAt ??= previous?.endedAt ?? Date.now()
  return Number.isSafeInteger(endedAt) && endedAt >= startedAt ? { startedAt, endedAt } : {}
}

function publicProse(text: string, done: boolean) {
  const visible = redact(text)
  if (looksSensitive(visible)) return '[redacted]'
  // URL userinfo, cloud keys and JWTs can span deltas. Don't display their
  // incomplete values before the credential detector can recognize them.
  return done ? visible : visible.replace(/\/\/[^\s/?#]*$|\b(?:AKIA|ASIA)[A-Z0-9]*$|\beyJ[\w.-]*$/, '[redacted]')
}

// Each notification replaces the row with the same item ID. Never stream unclassified
// agent text: the node's structured final result uses the same delta event as commentary.
export function activityFeed(emit: (event: Entry) => void, names: AgentNames = new Map(),
  provisional?: (text: string) => string) {
  const commentary = new Map<string, string>()
  const latest = new Map<string, Entry>()
  const workers = subagents(publish, names)
  const hidden = new Set<string>()
  const questions = new Set<string>()
  const reported = new Set<string>()
  const workerItems = new Map<string, string>()

  function entryId(id: string, worker?: string, threadId?: string) {
    if (!worker) return id
    // Worker item IDs are local to a turn. Keep protocol thread IDs out of logs.
    const key = JSON.stringify([threadId, worker, id])
    if (!workerItems.has(key)) workerItems.set(key, randomUUID())
    return workerItems.get(key)!
  }

  function publish(event: Entry) {
    const previous = latest.get(event.id)
    if (isDeepStrictEqual(previous, event)) return
    latest.set(event.id, event)
    if (event.subagent?.lifecycle && event.status !== 'running') stopTools(event.subagent.id, event.endedAt)
    emit(event)
  }

  // A terminal worker or parent event can arrive without a tool completion.
  // End its timer without implying success or authorizing an edit.
  function stopTools(agentId?: string, endedAt = Date.now()) {
    for (const entry of latest.values()) {
      if (entry.kind !== 'tool' || entry.subagent?.lifecycle || entry.status !== 'running' ||
          (agentId && entry.subagent?.id !== agentId)) continue
      const { status, ...stopped } = entry
      if (entry.startedAt !== undefined && endedAt >= entry.startedAt) stopped.endedAt = endedAt
      publish(stopped)
    }
  }

  function attribute(text: string, agent?: Agent) {
    return agent ? { text: 'Subagent ' + agent.name + ' · ' + text, subagent: workers.metadata(agent) } : { text }
  }

  function tool(id: string, item: Item, status: Entry['status'], text: string, agent?: Agent,
    edits?: Pick<Entry, 'editedPaths' | 'gitEvidence'>) {
    if (looksSensitive(text) || redact(text) !== text || /[\p{Cc}\p{Cf}]/u.test(text)) text = '[redacted]'
    publish({ id, kind: 'tool', status, ...attribute(text, agent), ...edits,
      ...toolTiming(item, latest.get(id), status === 'running') })
  }

  function message(id: string, text: string, agent?: Agent, done = false) {
    if (typeof text !== 'string' || !text.trim() || text.trimStart().startsWith('{')) return
    if (!done && provisional) text = provisional(text)
    if (agent) {
      // Stop before structured output even if the closing fence hasn't arrived.
      const [prose] = text.split(/```|~~~|\{|^[ \t]*(?:\[|<|::|>)/m, 1)
      const note = publicProse(prose, done).trim()
      if (!note || (agent.notes.has(note) && agent.notes.get(note) !== id)) {
        const previous = latest.get(id)
        if (done && previous) publish({ ...previous, text: '' })
        return
      }
      if (done) agent.notes.set(note, id)
      publish({ id, kind: 'commentary', ...attribute(note, agent) })
      return
    }
    publish({ id, kind: 'commentary', text: publicProse(text, done) })
  }

  function completedEdit(id: string, item: Item, source?: Source, agent?: Agent) {
    if (item?.type !== 'fileChange' || typeof item.id !== 'string' || !item.id || item.status !== 'completed' ||
        (item.exitCode != null && item.exitCode !== 0) || !Array.isArray(item.changes)) return
    const paths = new Set<string>()
    const gitEvidence: GitEvidence[] = []
    for (const change of item.changes) {
      const path = editPath(change?.path, source?.cwd)
      const move = change?.kind?.move_path ?? change?.kind?.movePath
      const destination = editPath(move, source?.cwd)
      if (path) paths.add(path)
      if (destination) paths.add(destination)
      if (path && move == null) {
        for (const proof of fileEvidence(path, change.kind?.type, change.diff)) gitEvidence.push(proof)
      }
    }
    // Spawn events can identify the worker without reporting its cwd. A file
    // name is still useful, but a relative path cannot authorize Git review.
    const summary = agent && agentEdit(item.changes)
    if (!paths.size && !summary) return
    tool(id, item, 'completed', agent ? summary ?? 'Edit files' : fileEdits(item.changes), agent, {
      ...(paths.size > 0 && { editedPaths: [...paths] }), ...(gitEvidence.length > 0 && { gitEvidence }),
    })
    return true
  }

  function observe(item: Item, done: boolean, params: Notification, source?: Source, agent?: Agent, summary = false) {
    if (!item?.id) return
    const id = entryId(item.id, source?.workerTurn, params.threadId)
    const previous = latest.get(id)
    // A later summary can omit the exit code or patch, or contain an older
    // snapshot. Keep the terminal result, accepting more precise timing.
    if (reported.has(id) && item.type !== 'agentMessage') {
      if (!done || item.status === 'inProgress') return
      if ((!previous || (previous.status === 'completed' && !previous.editedPaths)) &&
          completedEdit(id, item, source, agent)) return
      if (previous?.kind === 'tool' && !previous.subagent?.lifecycle) {
        publish({ ...previous, ...toolTiming(item, previous, false) })
      }
      return
    }
    if (done && item.type !== 'agentMessage') reported.add(id)
    if (done && completedEdit(id, item, source, agent)) return
    if (source?.workerTurn && !agent) return
    if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
      workers.observe(item, id, params.threadId, source?.rootThread)
      return
    }
    if (item.type === 'agentMessage') {
      if (agent && done) workers.stream(agent, id, false)
      const text = item.text || commentary.get(id) || ''
      if (done) commentary.delete(id)
      if (!visibleMessage(item)) {
        hidden.add(id)
        commentary.delete(id)
        if (previous) publish({ ...previous, text: '' })
      }
      if (hidden.has(id)) return
      if (item.questions?.length) questions.add(id)
      if (questions.has(id)) {
        if (agent && done && item.delivery === 'async' && !reported.has(id)) {
          reported.add(id)
          workers.question(agent, id)
        }
        return
      }
      // Async delivery can also carry the worker's private final answer.
      if (item.phase !== 'commentary' && !(item.delivery === 'async' && item.phase == null)) return
      if (summary && reported.has(id)) return
      if (done) reported.add(id)
      else commentary.set(id, text)
      message(id, text, agent, done)
      return
    }
    // A proposal or a failed patch isn't evidence of a file edit.
    if (summary && item.status === 'inProgress') return
    const text = agent && item.type === 'fileChange' ? 'Edit files' : toolName(item)
    if (!text) return
    const failed = ['failed', 'declined', 'interrupted'].includes(item.status ?? '') || !!item.exitCode
    tool(id, item, failed ? 'failed' : done ? 'completed' : 'running', text, agent)
  }

  return (method: string, params: Notification, source?: Source) => {
    const { thread, threadId, turn, item, itemId, delta, changes } = params
    if (method === 'session/finished') {
      workers.finish()
      stopTools()
      return
    }
    if (method === 'thread/started' && thread && source?.rootThread) return workers.thread(thread, source.rootThread)
    if (method === 'thread/status/changed' && threadId && params.status) return workers.status(threadId, params.status)
    const worker = source?.workerTurn
    if (worker && threadId && names.get(threadId) === null) return
    const linked = !!source?.rootTurn && turn?.rootTurnId === source.rootTurn
    const agent = worker && threadId ? workers.worker(threadId, linked, method === 'turn/started') : undefined
    if (agent && method === 'turn/started') workers.update(agent, 'started', turn)
    // Some providers send a summary instead of individual completion events.
    if (method === 'turn/completed') {
      // A worker first seen in the summary never had an observed start.
      // Record its actual outcome before any summary entries need metadata.
      if (agent && !agent.state) workers.update(agent, turn?.status, turn)
      if (Array.isArray(turn?.items)) for (const entry of turn.items) observe(entry, true, params, source, agent, true)
      if (agent) workers.update(agent, turn?.status, turn)
      return
    }
    if (item && (method === 'item/started' || method === 'item/completed')) {
      return observe(item, method === 'item/completed', params, source, agent)
    }
    if (!itemId || (worker && !agent)) return
    const id = entryId(itemId, worker, threadId)
    if (method === 'item/agentMessage/delta' && delta && commentary.has(id)) {
      const text = commentary.get(id)! + delta
      commentary.set(id, text)
      if (agent) workers.stream(agent, id, true)
      message(id, text, agent)
    }
    if (method === 'item/fileChange/patchUpdated' && changes && !reported.has(id)) {
      tool(id, { id, type: 'fileChange' }, 'running', agent ? 'Edit files' : fileEdits(changes), agent)
    }
  }
}

// A chat turn also has a provisional reply. Only the completed message supplies
// the authoritative text, including for older providers that omit the phase.
export function chatFeed(emit?: (event: ChatProgress) => void, names?: AgentNames, provisional?: (text: string) => string) {
  const activity = emit && activityFeed(emit, names, provisional)
  const hidden = new Set<string>()
  let reply: { id: string; text: string } | undefined

  return (method: string, params: Notification, source?: Source) => {
    if (source?.workerTurn) return activity?.(method, params, source)
    const { item, itemId, delta } = params
    const id = item?.id ?? itemId
    const blocked = (item?.type === 'agentMessage' && !visibleMessage(item)) || (id != null && hidden.has(id))
    if (blocked && id) hidden.add(id)
    activity?.(method, params, source)
    if (method === 'item/agentMessage/delta' && delta && !blocked && reply && itemId === reply.id) {
      reply.text += delta
      emit?.({ kind: 'answer', text: reply.text })
    }
    if (item?.type !== 'agentMessage') return
    const answer = item.phase === 'partial_answer' || item.phase === 'final_answer'
    if (method === 'item/started' && item.id && answer && !blocked) {
      reply = { id: item.id, text: item.text ?? '' }
      if (reply.text) emit?.({ kind: 'answer', text: reply.text })
    }
    if (method !== 'item/completed' || (!answer && item.phase != null)) return
    const previous = reply?.id === item.id ? reply : undefined
    if (previous) reply = undefined
    const text = blocked ? '' : item.text ?? ''
    if ((answer || previous) && text !== (previous?.text ?? '')) emit?.({ kind: 'answer', text })
    return text
  }
}
