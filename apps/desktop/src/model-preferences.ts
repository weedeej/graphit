import type { LiveChat } from './background'
import {
  isManagedProvider, validModelPreferences, validModelSettings, type Graph, type ModelCatalog, type ModelOption,
  type ModelPreferenceScope, type ModelPreferences, type ModelSettings, type Project, type Step,
} from './shared'

// A project's provider can receive private workspace context. Never inherit it in a different project.
const prefix = 'graphit.modelSettings.'
const chatPrefix = 'graphit.chatSettings.'

type ModelSelection = Pick<Step, 'modelSettings' | 'inheritedModelSettings'>

function copySettings(settings?: ModelSettings, scope?: ModelPreferenceScope) {
  const valid = scope ? validModelPreferences({ [scope]: settings }) : validModelSettings(settings)
  if (!valid) throw new Error('Invalid model settings.')
  return settings && { ...settings }
}

export function withModelPreferences(project: Project, preferences: ModelPreferences) {
  const updated = { ...project }
  if (Object.keys(preferences).length) updated.modelPreferences = structuredClone(preferences)
  else delete updated.modelPreferences
  return updated
}

export function withoutProviderPreferences(project: Project, providerId: string) {
  if (!project.modelPreferences) return project
  const entries = Object.entries(project.modelPreferences)
  const kept = entries.filter(([, settings]) => settings.provider !== providerId)
  return kept.length === entries.length ? project : withModelPreferences(project, Object.fromEntries(kept))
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

export function initialEffort(catalog: ModelCatalog, model?: ModelOption): string | undefined {
  if (!model) return
  const { defaults } = catalog
  if (model.model === defaults.model && defaults.effort && model.efforts?.includes(defaults.effort)) return defaults.effort
  if (model.defaultEffort && model.efforts?.includes(model.defaultEffort)) return model.defaultEffort
}

function supportedOptions(settings: ModelSettings, model?: ModelOption) {
  const { provider, effort, serviceTier, cyberAccessProgram } = settings
  const options: ModelSettings = {}
  if (effort && model?.efforts?.includes(effort)) options.effort = effort
  const standard = serviceTier === 'default' && model && (!provider || model.serviceTiers?.length)
  if (serviceTier && (standard || model?.serviceTiers?.some(t => t.id === serviceTier))) options.serviceTier = serviceTier
  if (cyberAccessProgram && model?.cyber?.includes(cyberAccessProgram)) options.cyberAccessProgram = cyberAccessProgram
  return options
}

export function supportedModelSettings(settings: ModelSettings, catalog: ModelCatalog): ModelSettings {
  const selected = catalog.models.find(item => item.model === (settings.model ?? catalog.defaults.model))
  const next = supportedOptions(settings, selected)
  if (settings.provider) next.provider = settings.provider
  if (settings.model) {
    next.model = settings.model
    // A continuing thread needs an explicit effort when selecting a model.
    const effort = next.effort ?? initialEffort(catalog, selected)
    if (effort) next.effort = effort
  }
  return next
}

function storedValue(key: string) {
  try {
    const stored = localStorage.getItem(key)
    if (stored !== null) return JSON.parse(stored)
  } catch { /* Missing, unreadable or invalid local preferences. */ }
}

function optionsPrefix(provider?: string) {
  return 'graphit.modelOptions.' + JSON.stringify(provider ?? null) + '.'
}

function optionsKey(projectId: string, provider: string | undefined, model: string) {
  return optionsPrefix(provider) + JSON.stringify([projectId, model])
}

// A provider choice is incomplete until the user picks one of its models.
function completeSettings(value: unknown): value is ModelSettings {
  return !!value && validModelSettings(value) && (!value.provider || !!value.model)
}

// Options belong to a model, never to the currently displayed node, canvas or chat.
export function rememberModelOptions(projectId: string, settings: ModelSettings | undefined, catalog?: ModelCatalog) {
  if (!completeSettings(settings)) return
  const { provider, model = catalog?.defaults.model, ...options } = settings
  if (!model || (!settings.model && !options.effort && !options.serviceTier && !options.cyberAccessProgram)) return
  const selected = catalog?.models.find(item => item.model === model)
  if (catalog && !selected) return
  const key = optionsKey(projectId, provider, model)
  const next = selected ? supportedOptions(settings, selected) : options
  try {
    if (next.effort || next.serviceTier || next.cyberAccessProgram) localStorage.setItem(key, JSON.stringify(next))
    else localStorage.removeItem(key)
  } catch { /* The current picker still works without persistent storage. */ }
}

export function selectModel(projectId: string, provider: string | undefined, catalog: ModelCatalog, model: string): ModelSettings {
  const options = storedValue(optionsKey(projectId, provider, model))
  const next: ModelSettings = provider ? { provider, model } : { model }
  if (validModelSettings(options) && options && !options.provider && !options.model) Object.assign(next, options)
  return supportedModelSettings(next, catalog)
}

export function lastModelSettings(projectId: string): ModelSettings | undefined {
  const value = storedValue(prefix + projectId)
  if (completeSettings(value) && Object.keys(value).length) return value
}

// A project has one live chat. Only that same chat can recover its unsent edits.
export function chatModelSettings(projectId: string, restored?: Pick<LiveChat, 'id' | 'settings'>,
  initial?: ModelSettings): ModelSettings | undefined {
  if (!restored) return initial
  const chat = storedValue(chatPrefix + projectId)
  // The only legacy record tied to a specific chat marks a removed provider.
  const value = chat ?? storedValue(prefix + projectId)
  if (value?.chatId === restored.id) {
    if (typeof value.removed === 'string' && isManagedProvider(value.removed)) return { provider: value.removed }
    if (chat?.settings === null) return
    if (completeSettings(chat?.settings)) return chat.settings
  }
  return restored.settings ?? initial
}

export function rememberChatSettings(projectId: string, chatId: string, settings?: ModelSettings) {
  if (settings !== undefined && !completeSettings(settings)) return
  try {
    // A deliberate Reset must win over the previous turn's settings on reconnect.
    localStorage.setItem(chatPrefix + projectId, JSON.stringify({ chatId, settings: settings ?? null }))
  } catch { /* Still apply the selection to the current chat. */ }
}

export function forgetProvider(id: string) {
  let keys: string[]
  try { keys = Object.keys(localStorage) } catch { return }
  const options = optionsPrefix(id)
  for (const key of keys) {
    try {
      if (key.startsWith(options) || (key.startsWith(prefix) && storedValue(key)?.provider === id)) {
        localStorage.removeItem(key)
      } else if (key.startsWith(chatPrefix)) {
        const chat = storedValue(key)
        // Deletion isn't Reset. Reconnecting must not revive the previous route.
        if (chat?.settings?.provider === id) localStorage.setItem(key, JSON.stringify({ chatId: chat.chatId, removed: id }))
      }
    } catch { /* A locked entry must not prevent cleanup in other projects. */ }
  }
}
