import { appRestartIntent, restartInstruction, type AppRestartIntent } from './app-restart'
import { redact } from './codex-activity'
import { restartDirective } from './restart-prompt'
import type { AppRestartRequest, RunState } from './run-state'
import type { Mention, Step } from './shared'

export type RestartSteering = { state: 'requested' | 'conditional' | 'cancelled'; instruction: string }

type Source = Extract<AppRestartIntent, { state: 'requested' }>['source'] | 'steering'
export type AppRestartSignal = { nodeId: string; source: Source } & (
  | { state: RestartSteering['state']; instruction?: string }
  | ({ state: 'pending' | 'consumed' } & AppRestartRequest)
  | { state: 'pending'; attemptId: string } // Quick Chat
)

// Only the user's own draft is eligible. The saved activity omits mention
// ranges, so it must independently support the same decision after redaction.
export function appRestartSteering(draft: { text: string; mentions?: Mention[] }): RestartSteering | undefined {
  const text = restartInstruction({ instruction: draft.text, mentions: { instruction: draft.mentions } })
  const state = restartDirective(text)
  if (state === 'none' || state === 'possible') return
  const instruction = redact(draft.text.trim())
  if (restartDirective(instruction) === state) return { state, instruction }
}

export function appRestartDirective(node: Step, steering?: RestartSteering): AppRestartSignal | undefined {
  const nodeId = node.id
  if (node.additionOf !== undefined || node.pending || node.rejected) return
  if (steering) {
    const { state, instruction } = steering
    return { nodeId, source: 'steering', state, ...(state === 'conditional' && { instruction }) }
  }
  if (node.restartApp === false) return { nodeId, source: 'manual', state: 'cancelled' }
  const intent = appRestartIntent(node)
  if (intent.state === 'requested') return { nodeId, ...intent }
  if (intent.state === 'possible' && restartDirective(restartInstruction(node)) === 'conditional') {
    return { nodeId, source: 'prompt', state: 'conditional' }
  }
}

export function appRestartSignal(node: Step, run?: RunState): AppRestartSignal | undefined {
  if (!run) return appRestartDirective(node)
  // A retry or handoff cannot re-arm a request by repeating its instruction.
  const handled = run.appRestarts?.find(record => record.nodeId === node.id)
  if (handled) return { ...handled }
  const approved = run.graph.nodes.find(task => task.id === node.id)
  const current = run.nodes.find(task => task.nodeId === node.id)
  if (approved && current) return appRestartDirective(approved, current.restartSteering)
}

export function appRestartGuidance(signal: AppRestartSignal | undefined, canCall = true): string {
  if (!signal) return ''
  const lines = [
    'Graphit desktop app restart ' + JSON.stringify(signal),
    'Graphit controls the full desktop app restart and automatic resume from the saved checkpoint. ' +
      'Never kill or relaunch Graphit yourself, including via shell commands. This does not request a worker restart or a build.',
  ]
  if (signal.source === 'both') lines.push('The user requested the same restart in the prompt and with the manual checkbox.')
  if (signal.state === 'consumed' || signal.state === 'pending') {
    lines.push('Graphit has already accepted this request. Continue the task without requesting another restart.')
  } else if (signal.state === 'cancelled') {
    lines.push('The user cancelled this request. Continue without restarting Graphit.')
  } else if (!canCall) {
    lines.push('Restart control is unavailable for this turn. Do not attempt a restart.')
  } else {
    const conditionMet = signal.state === 'conditional'
    const when = conditionMet ? 'Only if you verify the user’s restart condition is met, you' : 'You'
    lines.push(when + ' must call graphit_app_restart_ready(' + JSON.stringify({ conditionMet }) +
      ') once at a safe checkpoint after saving your work.')
    if (conditionMet) lines.push('If the condition is unmet or unverified, continue without calling the tool or restarting.')
    lines.push('After acceptance, return your result normally so Graphit can save the checkpoint. ' +
      'Make no further changes and do not wait for relaunch.')
  }
  return lines.join('\n')
}
