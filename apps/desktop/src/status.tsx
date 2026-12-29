import { Check, Circle, CircleAlert, CirclePause, CircleQuestionMark, CircleStop, LoaderCircle } from 'lucide-react'
import type { Progress, SubagentState } from './shared'

export const waitingLabel = 'Waiting for input'
const labels = {
  running: 'In progress', waiting: waitingLabel, completed: 'Completed', failed: 'Failed', stopped: 'Stopped',
  blocked: 'Blocked', rejected: 'Rejected',
}
const symbols = {
  running: LoaderCircle, waiting: CircleQuestionMark, completed: Check, failed: CircleAlert, stopped: CircleStop,
  blocked: CirclePause, rejected: CircleAlert,
}

export function Status({ event, rejected, waiting, decorative, state, streaming }: {
  event?: Pick<Progress, 'status'>; rejected?: boolean; waiting?: boolean; decorative?: boolean
  state?: SubagentState; streaming?: boolean
}) {
  const status = rejected ? 'rejected' : waiting ? 'waiting' : state ?? event?.status
  const Icon = status ? symbols[status] : Circle
  const label = status === 'running' && streaming ? 'Streaming' : status ? labels[status] : 'Ready'
  return (
    <span className={'status ' + (status ?? '')} title={label} aria-label={label} aria-hidden={decorative}
      role={streaming ? 'img' : undefined}>
      <Icon size={17} strokeWidth={status === 'completed' ? 3 : 2} />
    </span>
  )
}
