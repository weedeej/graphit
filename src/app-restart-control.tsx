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
  const state = appRestartView(step, run, chat)
  const description = state && appRestartLabel[state]
  return (
    <label className="app-restart-control" data-state={state} title={description}>
      <input type="checkbox" checked={!!state} disabled={disabled}
        aria-description={description} onChange={event => onChange(event.currentTarget.checked)} />
      Restart Graphit and resume automatically
    </label>
  )
}
