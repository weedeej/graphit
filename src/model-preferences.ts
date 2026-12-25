import { validModelSettings, type ModelSettings } from './shared'

// A project's provider can receive private workspace context. Never inherit it in a different project.
const prefix = 'graphit.modelSettings.'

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
    if (!key.startsWith(prefix)) continue
    const project = key.slice(prefix.length)
    if (lastModelSettings(project)?.provider === id) rememberModelSettings(project, undefined)
  }
}
