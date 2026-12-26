import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type { Activity, ChatProgress } from './shared'

type Entry = Omit<Activity, 'nodeId'>
type Change = { path: string; kind?: { type: string } }
type Item = {
  id: string
  type: string
  text?: string
  phase?: string | null
  moderation?: { moderated?: boolean; display?: { mode: string } | null } | null
  status?: string
  command?: string
  commandActions?: { type: string; path?: string }[]
  exitCode?: number | null
  changes?: Change[]
  action?: { type: string }
  tool?: string
  server?: string
  namespace?: string
}
type Notification = { item?: Item; itemId?: string; delta?: string; changes?: Change[] }

function visibleMessage(item: Item) {
  const display = item.moderation?.display
  return !item.moderation?.moderated && (!display || display.mode === 'show')
}

export function redact(text: string) {
  const sensitive = /(?:\b[\w-]*(?:password|token|api[_-]?key|secret|authorization|cookie)["']?\s*[:=]|\bbearer\s+|\bsk-)[^\n]*/gi
  return text.replace(sensitive, '[redacted]')
}

export function steerActivity(text: string, sender?: string): Entry {
  const event: Entry = { id: randomUUID(), kind: 'steer', text: redact(text.trim()) }
  if (sender) event.sender = redact(sender)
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
  if (!changes?.length) return 'Edit files'
  return changes.map(({ path, kind }) => {
    const verb = kind?.type === 'add' ? 'Add' : kind?.type === 'delete' ? 'Delete' : 'Edit'
    return verb + ' ' + basename(path)
  }).join(', ')
}

function toolName(item: Item) {
  switch (item.type) {
    case 'commandExecution': return commandName(item)
    case 'fileChange': return fileEdits(item.changes)
    case 'mcpToolCall':
    case 'dynamicToolCall': return [item.server ?? item.namespace, item.tool].filter(Boolean).join(' · ')
    case 'collabAgentToolCall': return item.tool?.replace(/[A-Z]/g, c => ' ' + c.toLowerCase()).replace(/^./, c => c.toUpperCase())
    case 'webSearch':
      if (item.action?.type === 'openPage') return 'Open web page'
      return item.action?.type === 'findInPage' ? 'Find on page' : 'Search the web'
    case 'imageView': return 'View image'
    case 'imageGeneration': return 'Generate image'
    case 'sleep': return 'Wait'
  }
}

// Each notification replaces the row with the same item ID. Never stream unclassified
// agent text: the node's structured final result uses the same delta event as commentary.
export function activityFeed(emit: (event: Entry) => void) {
  const commentary = new Map<string, string>()
  const latest = new Map<string, Entry>()

  function publish(event: Entry) {
    const previous = latest.get(event.id)
    if (previous?.text === event.text && previous.status === event.status) return
    latest.set(event.id, event)
    emit(event)
  }

  function message(id: string, text: string) {
    if (!text.trim() || text.trimStart().startsWith('{')) return
    publish({ id, kind: 'commentary', text: redact(text) })
  }

  return (method: string, params: Notification) => {
    const { item, itemId, delta, changes } = params
    if (method === 'item/agentMessage/delta' && itemId && delta && commentary.has(itemId)) {
      const text = commentary.get(itemId)! + delta
      commentary.set(itemId, text)
      message(itemId, text)
    }
    if (method === 'item/fileChange/patchUpdated' && itemId && changes) {
      publish({ id: itemId, kind: 'tool', text: fileEdits(changes), status: 'running' })
    }
    const done = method === 'item/completed'
    if ((!done && method !== 'item/started') || !item?.id) return
    const { id } = item
    if (item.type === 'agentMessage') {
      const text = item.text || commentary.get(id) || ''
      if (done) commentary.delete(id)
      if (item.phase !== 'commentary' || !visibleMessage(item)) return
      if (!done) commentary.set(id, text)
      message(id, text)
      return
    }
    const text = toolName(item)
    if (!text) return
    const failed = ['failed', 'declined', 'interrupted'].includes(item.status ?? '') || !!item.exitCode
    publish({ id, kind: 'tool', text, status: failed ? 'failed' : done ? 'completed' : 'running' })
  }
}

// A chat turn also has a provisional reply. Only the completed message supplies
// the authoritative text, including for older providers that omit the phase.
export function chatFeed(emit?: (event: ChatProgress) => void) {
  const shownCommentary = new Set<string>()
  const activity = emit && activityFeed(event => {
    if (event.kind === 'commentary') shownCommentary.add(event.id)
    emit(event)
  })
  const hidden = new Set<string>()
  let reply: { id: string; text: string } | undefined

  return (method: string, params: Notification) => {
    const { item, itemId, delta } = params
    const id = item?.id ?? itemId
    const blocked = (item?.type === 'agentMessage' && !visibleMessage(item)) || (id != null && hidden.has(id))
    if (blocked && id) {
      hidden.add(id)
      if (shownCommentary.delete(id)) emit?.({ id, kind: 'commentary', text: '' })
    }
    if (!blocked) activity?.(method, params)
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
