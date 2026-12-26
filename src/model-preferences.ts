import { validModelSettings, type ModelSettings, type Step } from './shared'

// A project's provider can receive private workspace context. Never inherit it in a different project.
const prefix = 'graphit.modelSettings.'
const taskPrefix = 'graphit.taskPreferences.'

export type TaskPreference = { text: string; settings: ModelSettings }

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
  return preferences.find(rule =>
    rule.settings.provider === defaults?.provider && task.includes(rule.text.toLowerCase())
  )?.settings
}

export function settingsForStep(node: Step, focus: string, preferences: TaskPreference[] = []): ModelSettings | undefined {
  if (node.modelSettings && node.inheritedModelSettings === undefined) return node.modelSettings
  const defaults = node.inheritedModelSettings ?? undefined
  if (node.modelSettings?.provider !== defaults?.provider) return node.modelSettings
  return matchPreference(preferences, focus, defaults) ?? defaults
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
    if (settings) localStorage.setItem(prefix + projectId, JSON.stringify(settings))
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
