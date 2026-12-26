import type { LiveChat } from './background'
import { validModelSettings, type ModelSettings, type Step } from './shared'

// A project's provider can receive private workspace context. Never inherit it in a different project.
const prefix = 'graphit.modelSettings.'
const taskPrefix = 'graphit.taskPreferences.'

export type TaskPreference = { text: string; settings: ModelSettings }
type ModelSelection = Pick<Step, 'modelSettings' | 'inheritedModelSettings'>

export function inheritedSelection(defaults?: ModelSettings): ModelSelection {
  return defaults ? { modelSettings: defaults, inheritedModelSettings: defaults } : {}
}

export function chatSelection({ settings, defaults, manual }: Pick<LiveChat, 'settings' | 'defaults' | 'manual'>): ModelSelection {
  return manual ? { modelSettings: settings } : { modelSettings: settings, inheritedModelSettings: defaults ?? null }
}

// An empty selection pins Codex config. Only Reset removes the manual choice.
export function chooseModel<T extends ModelSelection>(node: T, settings?: ModelSettings): T {
  const updated = { ...node }
  delete updated.inheritedModelSettings
  if (settings) updated.modelSettings = settings
  else delete updated.modelSettings
  return updated
}

export function isAutomaticSelection({ modelSettings, inheritedModelSettings }: ModelSelection) {
  return (!modelSettings || inheritedModelSettings !== undefined) &&
    modelSettings?.provider === inheritedModelSettings?.provider
}

export function validTaskPreference(rule: unknown): rule is TaskPreference {
  return !!rule && typeof rule === 'object' && 'text' in rule && typeof rule.text === 'string' &&
    !!rule.text.trim() && 'settings' in rule && validModelSettings(rule.settings) && !!rule.settings?.model
}

export function taskPreferences(projectId: string): TaskPreference[] {
  try {
    const stored = localStorage.getItem(taskPrefix + projectId)
    const rules: unknown = stored && JSON.parse(stored)
    if (Array.isArray(rules)) return rules.filter(validTaskPreference)
  } catch { /* Ignore unreadable preferences. */ }
  return []
}

export function saveTaskPreferences(projectId: string, rules: TaskPreference[]) {
  const valid = rules.filter(validTaskPreference)
  if (valid.length) localStorage.setItem(taskPrefix + projectId, JSON.stringify(valid))
  else localStorage.removeItem(taskPrefix + projectId)
}

export function matchTaskSettings(projectId: string, text: string, defaults?: ModelSettings) {
  return matchPreference(taskPreferences(projectId), text, defaults)
}

export function matchPreference(preferences: TaskPreference[], text: string, defaults?: ModelSettings) {
  const task = text.toLowerCase()
  const match = preferences.find(rule =>
    rule.settings.provider === defaults?.provider && task.includes(rule.text.toLowerCase())
  )?.settings
  if (!match) return
  if (defaults?.model === match.model) return defaults
  if (match.provider) return match
  // A Codex preference picks a model. Its catalog effort is only a fallback
  // until thread/start tells us the project's actual model.
  const { effort, ...target } = match
  return defaults?.model ? target : { ...target, ...defaults, model: match.model }
}

export function taskModelOptions(node: ModelSelection, settings?: ModelSettings, preferences?: TaskPreference[]) {
  if (!isAutomaticSelection(node) || !settings?.model || settings.provider ||
    settings.model === node.inheritedModelSettings?.model) return { settings }
  // Quick Chat follow-ups keep the original match even when their text changes.
  const rule = preferences?.find(({ settings: target }) => !target.provider && target.model === settings.model)
  return { settings, fallbackEffort: rule?.settings.effort }
}

export function settingsForStep(node: ModelSelection, focus: string, preferences: TaskPreference[] = []): ModelSettings | undefined {
  if (!isAutomaticSelection(node)) return node.modelSettings
  const defaults = node.inheritedModelSettings ?? undefined
  return matchPreference(preferences, focus, defaults) ?? defaults
}

export function dispatchModel(node: Step, preferences: TaskPreference[]): Step {
  const settings = settingsForStep(node, node.title + '\n' + node.instruction, preferences)
  if (settings === node.modelSettings) return node
  return { ...chooseModel(node, settings), inheritedModelSettings: node.inheritedModelSettings ?? null }
}

export function lastModelSettings(projectId: string): ModelSettings | undefined {
  try {
    const stored = localStorage.getItem(prefix + projectId)
    const value: unknown = stored && JSON.parse(stored)
    if (validModelSettings(value)) return value
  } catch { /* An unreadable preference leaves Codex defaults in effect. */ }
}

export function rememberModelSettings(projectId: string, settings?: ModelSettings) {
  // A provider choice is incomplete until the user picks one of its models.
  if (settings?.provider && !settings.model) return
  try {
    if (settings && Object.keys(settings).length) localStorage.setItem(prefix + projectId, JSON.stringify(settings))
    else localStorage.removeItem(prefix + projectId)
  } catch { /* Still apply the selection to the current node or chat. */ }
}

export function forgetProvider(id: string) {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(taskPrefix)) {
      const project = key.slice(taskPrefix.length)
      const rules = taskPreferences(project)
      const remaining = rules.filter(rule => rule.settings.provider !== id)
      if (remaining.length !== rules.length) saveTaskPreferences(project, remaining)
      continue
    }
    if (!key.startsWith(prefix)) continue
    const project = key.slice(prefix.length)
    if (lastModelSettings(project)?.provider === id) rememberModelSettings(project, undefined)
  }
}
