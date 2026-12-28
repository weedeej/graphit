import { randomUUID } from 'node:crypto'
import { basename, isAbsolute, parse, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { subagents, type Agent, type AgentEvent, type AgentNames, type AgentThread } from './codex-subagents'
import { fileEvidence, type GitEvidence } from './git-evidence'
import { looksSensitive } from './project-pins'
import type { Activity, ChatProgress } from './shared'

type Entry = Omit<Activity, 'nodeId'>
type Change = { path: string; diff?: string; kind?: { type: string; move_path?: string | null; movePath?: string | null } }
type Item = AgentEvent & {
  id: string
  text?: string
  phase?: string | null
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
  turn?: { items?: Item[]; status?: string; rootTurnId?: string }
}
type Source = { cwd?: string; workerTurn?: string; rootThread?: string; rootTurn?: string }

export function visibleMessage(item: Item) {
  const display = item.moderation?.display
  return !item.moderation?.moderated && (!display || display.mode === 'show')
}

export function redact(text: string) {
  const sensitive = /(?:\b[\w-]*(?:password|token|api[_-]?key|secret|authorization|cookie)["']?\s*[:=]|\bbearer\s+|\bsk-)[^\n]*/gi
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
  for (const change of changes) {
    if (typeof change?.path !== 'string' || /[\p{Cc}\p{Cf}]/u.test(change.path)) continue
    const name = basename(change.path)
    if (!name.trim() || name === '.' || name === '..' || looksSensitive(name) || redact(name) !== name) continue
    return fileEdits([change]) + (changes.length > 1 ? '…' : '')
  }
}

function editPath(file: unknown, cwd?: string) {
  if (typeof file !== 'string' || !file || file.includes('\0')) return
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

function entryId(id: string, worker?: string) {
  return worker ? worker + ':' + id : id
}

// Show the latest complete thought. Stop at the first structured block,
// even if a closing fence hasn't arrived yet.
function agentNote(text: string, done: boolean) {
  const [prose] = text.split(/```|~~~|\{|^[ \t]*(?:\[|<|::|>)/m, 1)
  const visible = redact(prose)
  if (looksSensitive(visible)) return
  const notes = visible.split(/\r?\n|(?<=[.!?])\s+|(?<=[。！？])/)
  if (!done && !/[.!?。！？]\s*$/.test(prose)) notes.pop()
  return notes.findLast(note => note.trim() && note.trim() !== '[redacted]')?.trim().replace(/\s+/g, ' ')
}

// Each notification replaces the row with the same item ID. Never stream unclassified
// agent text: the node's structured final result uses the same delta event as commentary.
export function activityFeed(emit: (event: Entry) => void, names: AgentNames = new Map()) {
  const commentary = new Map<string, string>()
  const latest = new Map<string, Entry>()
  const workers = subagents(publish, names)
  const hidden = new Set<string>()
  const reported = new Set<string>()

  function publish(event: Entry) {
    const previous = latest.get(event.id)
    if (isDeepStrictEqual(previous, event)) return
    latest.set(event.id, event)
    emit(event)
  }

  function message(id: string, text: string, agent?: Agent, done = false) {
    if (typeof text !== 'string' || !text.trim() || text.trimStart().startsWith('{')) return
    if (agent) {
      const note = agentNote(text, done)
      if (!note || (agent.notes.has(note) && agent.notes.get(note) !== id)) return
      agent.notes.set(note, id)
      publish({ id, kind: 'commentary', text: 'Subagent ' + agent.name + ' · ' + note })
      return
    }
    publish({ id, kind: 'commentary', text: redact(text) })
  }

  function completedEdit(item: Item, source?: Source, agent?: Agent) {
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
    const id = entryId(item.id, source?.workerTurn)
    const text = agent ? 'Subagent ' + agent.name + ' · ' + (summary ?? 'Edit files') : fileEdits(item.changes)
    publish({ id, kind: 'tool', text, status: 'completed', ...(paths.size > 0 && { editedPaths: [...paths] }),
      ...(gitEvidence.length > 0 && { gitEvidence }) })
    return true
  }

  return (method: string, params: Notification, source?: Source) => {
    const { item, itemId, delta, changes } = params
    if (method === 'thread/started' && params.thread && source?.rootThread) {
      workers.thread(params.thread, source.rootThread)
      return
    }
    const worker = source?.workerTurn
    if (worker && params.threadId && names.get(params.threadId) === null) return
    const linked = !!source?.rootTurn && params.turn?.rootTurnId === source.rootTurn
    const agent = worker && params.threadId
      ? workers.worker(params.threadId, linked, method === 'turn/started') : undefined
    if (agent && method === 'turn/started') workers.update(agent, 'started')
    // A summary may be the only report of an edit or a lifecycle change.
    if (method === 'turn/completed') {
      if (Array.isArray(params.turn?.items)) for (const entry of params.turn.items) {
        if (completedEdit(entry, source, agent) || !entry?.id || (worker && !agent)) continue
        const id = entryId(entry.id, worker)
        if (!reported.has(id)) workers.observe(entry, id, params.threadId, source?.rootThread)
      }
      if (agent) workers.update(agent, params.turn?.status)
      return
    }
    const done = method === 'item/completed'
    if (done && item && completedEdit(item, source, agent)) return
    if (worker && !agent) return
    const localId = item?.id ?? itemId
    if (!localId) return
    const id = entryId(localId, worker)
    if (method === 'item/agentMessage/delta' && itemId && delta && commentary.has(id)) {
      const text = commentary.get(id)! + delta
      commentary.set(id, text)
      message(id, text, agent)
    }
    if (!worker && method === 'item/fileChange/patchUpdated' && itemId && changes) {
      publish({ id: itemId, kind: 'tool', text: fileEdits(changes), status: 'running' })
    }
    if ((!done && method !== 'item/started') || !item?.id) return
    if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
      if (done) reported.add(id)
      workers.observe(item, id, params.threadId, source?.rootThread)
      return
    }
    if (item.type === 'agentMessage') {
      const text = item.text || commentary.get(id) || ''
      if (done) commentary.delete(id)
      if (agent && !visibleMessage(item)) {
        hidden.add(id)
        commentary.delete(id)
        if (latest.has(id)) publish({ id, kind: 'commentary', text: '' })
      }
      if (hidden.has(id)) return
      if (item.phase !== 'commentary' || !visibleMessage(item)) return
      if (!done) commentary.set(id, text)
      message(id, text, agent, done)
      return
    }
    if (worker) return
    const text = toolName(item)
    if (!text) return
    const failed = ['failed', 'declined', 'interrupted'].includes(item.status ?? '') || !!item.exitCode
    publish({ id, kind: 'tool', text, status: failed ? 'failed' : done ? 'completed' : 'running' })
  }
}

// A chat turn also has a provisional reply. Only the completed message supplies
// the authoritative text, including for older providers that omit the phase.
export function chatFeed(emit?: (event: ChatProgress) => void, names?: AgentNames) {
  const shownCommentary = new Set<string>()
  const activity = emit && activityFeed(event => {
    if (event.kind === 'commentary') shownCommentary.add(event.id)
    emit(event)
  }, names)
  const hidden = new Set<string>()
  let reply: { id: string; text: string } | undefined

  return (method: string, params: Notification, source?: Source) => {
    if (source?.workerTurn) return activity?.(method, params, source)
    const { item, itemId, delta } = params
    const id = item?.id ?? itemId
    const blocked = (item?.type === 'agentMessage' && !visibleMessage(item)) || (id != null && hidden.has(id))
    if (blocked && id) {
      hidden.add(id)
      if (shownCommentary.delete(id)) emit?.({ id, kind: 'commentary', text: '' })
    }
    if (!blocked) activity?.(method, params, source)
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
