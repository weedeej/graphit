import { Clock } from 'lucide-react'
import { createContext, useContext, useSyncExternalStore, type RefCallback } from 'react'
import type { Timing } from './shared'
import { elapsedMs } from './subagent-activity'
import './activity-duration.css'

type ActivityDurationProps = {
  timing: Timing
  active: boolean
  variant?: 'status' | 'source' | 'entry'
}

export const ObserveDuration = createContext<RefCallback<HTMLTimeElement> | undefined>(undefined)

// Share one clock across views. Each subscriber only renders when its displayed second changes.
const listeners = new Set<() => void>()
let interval: number

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (listeners.size === 1) interval = window.setInterval(() => listeners.forEach(tick => tick()), 250)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) window.clearInterval(interval)
  }
}

function idle() {
  return () => {}
}

export function ActivityDuration({ timing, active, variant = 'status' }: ActivityDurationProps) {
  const observe = useContext(ObserveDuration)
  const live = active && timing.startedAt !== undefined && timing.endedAt === undefined
  const getSeconds = () => {
    const elapsed = elapsedMs(timing, live ? Date.now() : undefined)
    return elapsed === undefined ? undefined : Math.floor(elapsed / 1000)
  }
  const seconds = useSyncExternalStore(live ? subscribe : idle, getSeconds, getSeconds)
  if (seconds === undefined) return null

  const minutes = Math.floor(seconds / 60)
  const label = (minutes ? minutes + 'm ' : '') + (seconds % 60) + 's'
  return (
    <time ref={live ? observe : undefined} className="activity-duration" data-variant={variant} dateTime={'PT' + seconds + 'S'}
      aria-live="off" aria-label={'Duration, ' + label}>
      {variant !== 'entry' && <Clock aria-hidden="true" />}
      <span>{label}</span>
    </time>
  )
}
