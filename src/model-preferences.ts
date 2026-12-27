import type { LiveChat } from './background'
import { isManagedProvider, validModelSettings, type ModelSettings, type Step } from './shared'

// A project's provider can receive private workspace context. Never inherit it in a different project.
const prefix = 'graphit.modelSettings.'

type ModelSelection = Pick<Step, 'modelSettings' | 'inheritedModelSettings'>

export function inheritedSelection(defaults?: ModelSettings): ModelSelection {
  return defaults ? { modelSettings: defaults, inheritedModelSettings: defaults } : {}
}

// An empty selection pins Codex config. Only Reset removes the manual choice.
export function chooseModel<T extends ModelSelection>(node: T, settings?: ModelSettings): T {
  const updated = { ...node }
  delete updated.inheritedModelSettings
  if (settings) updated.modelSettings = settings
  else delete updated.modelSettings
  return updated
}

// One live Quick Chat per project. Existing nodes retain their own saved choices.
type SelectionListener = { id: string; update: (settings?: ModelSettings) => void }
const chats = new Map<string, SelectionListener>()

export function followModelSettings(projectId: string, chat: SelectionListener) {
  chats.set(projectId, chat)
  return () => { chats.delete(projectId) }
}

export function lastModelSettings(projectId: string, restored?: Pick<LiveChat, 'id' | 'settings'>): ModelSettings | undefined {
  try {
    const stored = localStorage.getItem(prefix + projectId)
    if (stored === null) return restored?.settings
    const value = JSON.parse(stored)
    if (restored && value?.chatId === restored.id && typeof value.removed === 'string' && isManagedProvider(value.removed)) {
      return { provider: value.removed }
    }
    if (validModelSettings(value) && value && (restored || Object.keys(value).length)) return value
  } catch { return restored?.settings }
}

export function rememberModelSettings(projectId: string, settings?: ModelSettings) {
  // A provider choice is incomplete until the user picks one of its models.
  if (settings?.provider && !settings.model) return
  try {
    // A deliberate Reset must win over the previous turn's settings on reconnect.
    localStorage.setItem(prefix + projectId, JSON.stringify(settings ?? null))
  } catch { /* Still apply the selection to the current node or chat. */ }
  chats.get(projectId)?.update(settings)
}

export function forgetProvider(id: string) {
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix)) continue
    const project = key.slice(prefix.length)
    if (lastModelSettings(project)?.provider !== id) continue
    // Deletion isn't Reset. A reconnect must not route to the old provider
    // if this one was chosen and deleted between sends.
    const chat = chats.get(project)
    if (chat) localStorage.setItem(key, JSON.stringify({ chatId: chat.id, removed: id }))
    else localStorage.removeItem(key)
  }
}
