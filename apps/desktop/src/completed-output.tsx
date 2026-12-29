import type { ComponentPropsWithRef } from 'react'
import { ActivityDuration } from './activity-duration'
import { nodeResultPreviewText } from './node-result-preview'
import type { Progress } from './shared'
import { Status } from './status'
import './canvas-preview.css'

type CompletedOutputProps = ComponentPropsWithRef<'div'> & {
  event: Progress
  tracking: boolean
}

export function CompletedOutput({ event, tracking, ...props }: CompletedOutputProps) {
  const text = nodeResultPreviewText(event)
  if (!text) return null
  return (
    <div {...props} role="region" aria-label="Completed node output"
      className={'canvas-preview completed-output' + (tracking ? ' tracking' : '')}>
      <div className="canvas-preview-summary">
        <span className="canvas-preview-flag"><Status event={event} decorative />Completed</span>
        <ActivityDuration timing={event} active={false} />
      </div>
      <div className="canvas-preview-excerpt" tabIndex={0}>{text}</div>
    </div>
  )
}
