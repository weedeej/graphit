import { appRestartIntent } from './app-restart'
import type { AppRestartRequest, RunState } from './run-state'
import type { Step } from './shared'

export type AppRestartSignal = { nodeId: string; source: 'manual' } & (
  | { state: 'requested' }
  | ({ state: 'pending' | 'consumed' | 'failed' } & AppRestartRequest)
)

export function appRestartDirective(node: Step) {
  const intent = appRestartIntent(node)
  if (intent.state === 'requested') return { nodeId: node.id, ...intent }
}

export function appRestartSignal(node: Step, run?: RunState): AppRestartSignal | undefined {
  if (!run) return appRestartDirective(node)
  const approved = run.graph.nodes.find(task => task.id === node.id)
  const request = approved && appRestartDirective(approved)
  if (!request || !run.nodes.some(task => task.nodeId === node.id)) return
  // A retry or handoff cannot re-arm a request by repeating its instruction.
  const handled = run.appRestarts?.find(record => record.nodeId === node.id && record.source === request.source)
  return handled ?? request
}

export function appRestartGuidance(signal: AppRestartSignal | undefined, canCall = true): string {
  if (!signal) return ''
  const lines = [
    'Graphit desktop app restart ' + JSON.stringify(signal),
    'Only the checkbox controls this request. Never kill or relaunch Graphit yourself, including via shell commands.',
  ]
  if (signal.state === 'requested') {
    lines.push('Finish the task normally. Graphit handles the verified desktop build, restart and automatic resume ' +
      'only after the whole task succeeds, including any handoff steps. Do not wait for the restart.')
    if (canCall) lines.push('You may report readiness with graphit_app_restart_ready({}) after saving your work. ' +
      'This is optional and cannot trigger a restart.')
  } else {
    lines.push('Continue the task without requesting another restart.')
  }
  return lines.join('\n')
}
