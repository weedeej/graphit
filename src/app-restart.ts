import { hasRestartLanguage, restartPrompt } from './restart-prompt'
import type { Step } from './shared'

type RestartStep = Pick<Step, 'instruction' | 'mentions' | 'restartApp' | 'peerRestart' | 'additionOf' | 'pending' | 'rejected'>

export type AppRestartIntent =
  | { state: 'none' }
  | { state: 'possible'; source: 'prompt' }
  | { state: 'requested'; source: 'prompt' | 'manual' | 'both' }

function editable(step: RestartStep) {
  return step.additionOf === undefined && !step.pending && !step.rejected
}

export function restartInstruction(step: Pick<RestartStep, 'instruction' | 'mentions'>) {
  const mentions = step.mentions?.instruction
  if (!mentions?.length) return step.instruction
  // Mention labels can contain sentences of their own. Keep a placeholder
  // between words but skip lines that consist entirely of references.
  let text = '', offset = 0
  for (const { start, end } of mentions) {
    text += step.instruction.slice(offset, start) + '\uFFFC'
    offset = end
  }
  text += step.instruction.slice(offset)
  return text.replace(/^[ \t]*(?:\uFFFC[ \t]*)+$/gm, '')
}

function promptIntent(step: RestartStep) {
  return step.peerRestart ? 'none' : restartPrompt(restartInstruction(step))
}

export function appRestartIntent(step: RestartStep): AppRestartIntent {
  if (!editable(step) || step.restartApp === false) return { state: 'none' }
  const state = promptIntent(step)
  if (step.restartApp === true) return { state: 'requested', source: state === 'requested' ? 'both' : 'manual' }
  return state === 'none' ? { state } : { state, source: 'prompt' }
}

export function setAppRestart<T extends RestartStep>(step: T, checked: boolean): T & RestartStep {
  if (!editable(step)) return step
  const updated = { ...step }
  if (checked || promptIntent(step) === 'requested') updated.restartApp = checked
  else delete updated.restartApp
  return updated
}

// An incidental edit must not re-enable a cancelled request or authorize a peer.
export function appRestartAfterEdit<T extends RestartStep>(before: RestartStep, after: T): T & RestartStep {
  const updated = { ...after }
  const retained = before.instruction === after.instruction || hasRestartLanguage(after.instruction)
  if (before.restartApp === true || (before.restartApp === false && retained)) {
    updated.restartApp = before.restartApp
  } else delete updated.restartApp
  if (before.peerRestart && retained) updated.peerRestart = true
  else delete updated.peerRestart
  return updated
}
