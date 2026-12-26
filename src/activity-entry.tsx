import { ArrowRight } from 'lucide-react'
import { useCallback, useLayoutEffect, useRef, type HTMLAttributes } from 'react'
import { AgentReply } from './agent-reply'
import { FailedCheckAction } from './result-actions'
import type { Activity, Progress } from './shared'
import './activity-entry.css'

type ActivityFeedProps = HTMLAttributes<HTMLDivElement> & {
  activity: readonly Omit<Activity, 'nodeId'>[]
  progress?: readonly Progress[]
}

export function ActivityFeed({ activity, progress, ...props }: ActivityFeedProps) {
  const feed = useRef<HTMLDivElement>(null)
  const previousBottom = useRef(0)
  const followLatest = useCallback(() => {
    const element = feed.current
    // A minimized chat has no viewport. Keep the last visible bottom for restore.
    if (!element?.clientHeight) return
    // The reader can reach the old bottom before the browser delivers the scroll event.
    const bottom = element.scrollHeight - element.clientHeight
    if (Math.abs(element.scrollTop - previousBottom.current) <= 1) element.scrollTop = bottom
    previousBottom.current = bottom
  }, [])
  useLayoutEffect(followLatest, [activity, progress, followLatest])
  // A question can resize the log without changing its entries.
  useLayoutEffect(() => {
    const resize = new ResizeObserver(followLatest)
    resize.observe(feed.current!)
    return () => resize.disconnect()
  }, [followLatest])

  return <div {...props} ref={feed} />
}

type ActivityEntryProps = {
  item: Omit<Activity, 'nodeId'>
  active: boolean
  followUp?: { projectId: string; source: string }
}

const toolLabels = { running: 'Running', completed: 'Completed', failed: 'Failed' }

function editedPathCount(paths: Activity['editedPaths']) {
  if (!Array.isArray(paths)) return 0
  return new Set(paths.filter(path =>
    typeof path === 'string' && /^(?:[a-z]:[\\/]|\/|\\\\)/i.test(path) && !path.includes('\0')
  )).size
}

export function ActivityEntry({ item, active, followUp }: ActivityEntryProps) {
  if (item.kind === 'commentary') return <div className="output commentary"><AgentReply text={item.text} /></div>
  if (item.kind === 'prompt-reply') return <div className="output steer user"><strong>You answered</strong></div>
  if (item.kind === 'steer') return (
    <div className={item.sender ? 'output steer' : 'output steer user'}>
      <strong>{item.sender ? 'Message from ' + item.sender : 'You steered'}</strong>
      <span>{item.text}</span>
    </div>
  )
  const status = item.status === 'running' && !active ? undefined : item.status
  const count = status === 'completed' ? editedPathCount(item.editedPaths) : 0
  return (
    <>
      <div className="tool-entry" data-status={status ?? 'inactive'}>
        <span className="tool-dot" role="img" aria-label={status && toolLabels[status]} aria-hidden={!status} />
        <span className="output">{item.text}</span>
        {count > 0 && (
          <div className="tool-result">
            <ArrowRight aria-hidden="true" />
            <span>{count} {count === 1 ? 'path' : 'paths'} changed</span>
          </div>
        )}
      </div>
      {item.status === 'failed' && followUp && <FailedCheckAction {...followUp} text={item.text} draftKey={item} />}
    </>
  )
}
