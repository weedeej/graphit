import { Check, CircleAlert, LoaderCircle, SquareTerminal } from 'lucide-react'
import { useCallback, useLayoutEffect, useRef, type HTMLAttributes } from 'react'
import { AgentReply } from './agent-reply'
import { FailedCheckAction } from './result-actions'
import type { Activity, Progress } from './shared'

type ActivityFeedProps = HTMLAttributes<HTMLDivElement> & {
  activity: readonly Activity[]
  progress?: readonly Progress[]
}

export function ActivityFeed({ activity, progress, ...props }: ActivityFeedProps) {
  const feed = useRef<HTMLDivElement>(null)
  const previousBottom = useRef(0)
  const followLatest = useCallback(() => {
    const element = feed.current
    if (!element) return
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

export function ActivityEntry({ item, active, followUp }: ActivityEntryProps) {
  if (item.kind === 'commentary') return <div className="output commentary"><AgentReply text={item.text} /></div>
  if (item.kind === 'steer') return (
    <div className={item.sender ? 'output steer' : 'output steer user'}>
      <strong>{item.sender ? 'Message from ' + item.sender : 'You steered'}</strong>
      <span>{item.text}</span>
    </div>
  )
  return (
    <>
      <div className="tool-entry">
        <SquareTerminal />
        <span className="output">{item.text}</span>
        {active && item.status === 'running' && <LoaderCircle aria-label="Running" />}
        {item.status === 'completed' && <Check aria-label="Completed" />}
        {item.status === 'failed' && <CircleAlert aria-label="Failed" />}
      </div>
      {item.status === 'failed' && followUp && <FailedCheckAction {...followUp} text={item.text} draftKey={item} />}
    </>
  )
}
