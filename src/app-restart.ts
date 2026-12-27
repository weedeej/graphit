import type { RunState } from './run-state'
import type { Step } from './shared'

type RestartStep = Pick<Step, 'restartApp' | 'additionOf' | 'pending' | 'rejected'>

function editable(step: RestartStep) {
  return step.additionOf === undefined && !step.pending && !step.rejected
}

export function appRestartIntent(step: RestartStep) {
  return editable(step) && step.restartApp === true
    ? { state: 'requested', source: 'manual' } as const
    : { state: 'none' } as const
}

export function setAppRestart(step: Step, checked: boolean): Step {
  return editable(step) ? { ...step, restartApp: checked } : step
}

export function hasFailedRestart(run?: RunState) {
  return !!run?.appRestarts?.some(record => record.state === 'failed')
}
