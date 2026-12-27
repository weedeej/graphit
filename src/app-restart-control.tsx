import { appRestartLabel, appRestartView, type RestartDraft } from './app-restart-view'
import type { RunState } from './run-state'
import type { ChatRestartState } from './shared'
import './app-restart-control.css'

type Props = {
  step: RestartDraft
  run?: RunState
  chat?: ChatRestartState
  disabled?: boolean
  onChange: (checked: boolean) => void
}

export function AppRestartControl({ step, run, chat, disabled, onChange }: Props) {
  const { draft, intent, status } = appRestartView(step, run, chat)
  // Steering applies to this run. Edits always target the saved node.
  const checked = (disabled ? intent : draft).state === 'requested'
  const state = status ?? intent.state
  const description = state === 'none' ? undefined : appRestartLabel[state]
  return (
    <label className="app-restart-control" data-state={state} title={description}>
      <input type="checkbox" checked={checked} disabled={disabled}
        aria-description={description} onChange={event => onChange(event.currentTarget.checked)} />
      Restart Graphit and resume automatically
    </label>
  )
}
