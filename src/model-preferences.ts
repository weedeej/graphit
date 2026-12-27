import type { LiveChat } from './background'
import {
  isManagedProvider, validModelPreferences, validModelSettings, type Graph, type ModelPreferenceScope,
  type ModelPreferences, type ModelSettings, type Step,
} from './shared'

// A project's provider can receive private workspace context. Never inherit it in a different project.
const prefix = 'graphit.modelSettings.'

type ModelSelection = Pick<Step, 'modelSettings' | 'inheritedModelSettings'>

function copySettings(settings?: ModelSettings, scope?: ModelPreferenceScope) {
  const valid = scope ? validModelPreferences({ [scope]: settings }) : validModelSettings(settings)
  if (!valid) throw new Error('Invalid model settings.')
  return settings && { ...settings }
}

// Only creation consults lastCanvas. A saved canvas with no selection uses Codex config.
export function newCanvasSelection(preferences?: ModelPreferences): Pick<Graph, 'modelSettings'> {
  const modelSettings = copySettings(preferences?.lastCanvas, 'lastCanvas')
  return modelSettings ? { modelSettings } : {}
}

export function inheritedSelection(defaults?: ModelSettings): ModelSelection {
  const modelSettings = copySettings(defaults)
  return modelSettings ? { modelSettings, inheritedModelSettings: modelSettings } : {}
}

// An empty selection pins Codex config. Only Reset removes the manual choice.
export function chooseModel<T extends ModelSelection>(node: T, settings?: ModelSettings): T {
  const updated = { ...node }
  delete updated.inheritedModelSettings
  const selection = copySettings(settings)
  if (selection) updated.modelSettings = selection
  else delete updated.modelSettings
  return updated
}

export function chooseCanvasModel(graph: Graph, settings?: ModelSettings): Graph {
  // Retire old per-node copies even on Reset so they cannot reappear later.
  const nodes = graph.nodes.map(node => node.inheritedModelSettings === undefined ? node : chooseModel(node))
  return { ...chooseModel(graph, settings), nodes }
}

export type ModelTarget =
  | { kind: 'canvas'; graph: Graph }
  | { kind: 'node'; graph: Graph; node: Step; preferences?: ModelPreferences }
  | { kind: 'quickChat'; settings?: ModelSettings; preferences?: ModelPreferences }
  | { kind: 'subagent'; parent: ModelSettings | undefined }

// Select one complete choice. Missing fields are left to the selected provider.
export function resolveModelSettings(target: ModelTarget): ModelSettings | undefined {
  switch (target.kind) {
    case 'canvas': return copySettings(target.graph.modelSettings)
    case 'node': {
      const { node, graph, preferences } = target
      if (node.inheritedModelSettings === undefined && node.modelSettings !== undefined) {
        return copySettings(node.modelSettings)
      }
      if (node.agentCreated && preferences?.agentNode !== undefined) {
        return copySettings(preferences.agentNode, 'agentNode')
      }
      if (graph.modelSettings !== undefined) return copySettings(graph.modelSettings)
      return copySettings(node.inheritedModelSettings ?? undefined)
    }
    case 'quickChat':
      return target.settings !== undefined ? copySettings(target.settings)
        : copySettings(target.preferences?.quickChat, 'quickChat')
    case 'subagent': return copySettings(target.parent)
  }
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
  if (!validModelSettings(settings) || (settings?.provider && !settings.model)) return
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
