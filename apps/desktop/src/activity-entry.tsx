import { ArrowRight } from 'lucide-react'
import { memo, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, type HTMLAttributes, type Ref } from 'react'
import { ActivityDuration, ObserveDuration } from './activity-duration'
import { AgentReply } from './agent-reply'
import { FailedCheckAction } from './result-actions'
import type { Activity, Progress } from './shared'
import { subagentActive } from './subagent-activity'
import './activity-entry.css'

type ActivityFeedProps = HTMLAttributes<HTMLDivElement> & {
  activity: readonly Omit<Activity, 'nodeId'>[]
  progress?: readonly Progress[]
  preservePositionOnResize?: boolean
  syncPosition?: Ref<() => void>
}

export function ActivityFeed({ activity, progress, preservePositionOnResize, syncPosition, children, ...props }: ActivityFeedProps) {
  const feed = useRef<HTMLDivElement>(null)
  const position = useRef({ top: 0, bottom: 0, height: 0 })
  const followLatest = useCallback(() => {
    const element = feed.current
    // A minimized chat has no viewport. Keep the last visible bottom for restore.
    if (!element?.clientHeight) return
    const previous = position.current
    const height = element.scrollHeight
    const bottom = height - element.clientHeight
    // A taller viewport can temporarily clamp a paused reader to the end.
    // Restore their position when it fits again. A user scroll can also
    // arrive before its event, so trust a different offset immediately.
    const clamped = Math.min(previous.top, previous.bottom, bottom)
    const restore = preservePositionOnResize && height >= previous.height && element.scrollTop === clamped
    const top = restore ? previous.top : element.scrollTop
    const target = Math.abs(top - previous.bottom) <= 1 ? bottom : top
    if (element.scrollTop !== target) element.scrollTop = target
    position.current = { top: target, bottom, height }
  }, [preservePositionOnResize])
  useImperativeHandle(syncPosition, () => followLatest, [followLatest])
  useLayoutEffect(followLatest, [activity, progress, followLatest])
  // A prompt can resize the viewport. A wider clock can wrap a row inside it.
  const observe = useMemo(() => {
    let resize: ResizeObserver
    return (element: HTMLElement | null) => {
      if (!element) return
      resize ??= new ResizeObserver(followLatest)
      resize.observe(element)
      return () => resize.unobserve(element)
    }
  }, [followLatest])
  useLayoutEffect(() => observe(feed.current), [observe])

  return <div {...props} ref={feed} onScroll={!preservePositionOnResize ? props.onScroll : event => {
    const element = event.currentTarget
    const { top, bottom } = position.current
    if (element.scrollHeight - element.clientHeight === bottom && element.scrollTop !== Math.min(top, bottom)) {
      position.current.top = element.scrollTop
    }
    props.onScroll?.(event)
  }}>
    <ObserveDuration value={observe}>{children}</ObserveDuration>
  </div>
}

type ActivityEntryProps = {
  item: Omit<Activity, 'nodeId'>
  active: boolean
  // A prompt hides the running indicator while the turn's clock continues.
  live?: boolean
  followUp?: { projectId: string; source: string }
}

const toolLabels = { running: 'Running', completed: 'Completed', failed: 'Failed' }

function editedPathCount(paths: Activity['editedPaths']) {
  if (!Array.isArray(paths)) return 0
  return new Set(paths.filter(path =>
    typeof path === 'string' && /^(?:[a-z]:[\\/]|\/|\\\\)/i.test(path) && !path.includes('\0')
  )).size
}

// Streaming replaces one record at a time. Leave the other rows mounted and
// let their live clocks update independently through ActivityDuration.
export const ActivityEntry = memo(function ActivityEntry({ item, active, live = active, followUp }: ActivityEntryProps) {
  if (item.kind === 'commentary') return <div className="output commentary"><AgentReply text={item.text} /></div>
  if (item.kind === 'prompt-reply') return <div className="output steer user"><strong>You answered</strong></div>
  if (item.kind === 'steer') return (
    <div className={item.sender ? 'output steer' : 'output steer user'}>
      <strong>{item.sender ? 'Message from ' + item.sender
        : item.connectionId ? 'You steered via MCP ' + item.connectionId : 'You steered'}</strong>
      <span>{item.text}</span>
    </div>
  )
  const status = item.status === 'running' && !active ? undefined : item.status
  const running = item.subagent?.lifecycle ? subagentActive(item.subagent.state) : item.status === 'running'
  const count = status === 'completed' ? editedPathCount(item.editedPaths) : 0
  return (
    <>
      <div className="tool-entry" data-status={status ?? 'inactive'}>
        <span className="tool-dot" role="img" aria-label={status && toolLabels[status]} aria-hidden={!status} />
        <span className="output">{item.text}</span>
        <ActivityDuration timing={item} active={live && running} variant="entry" />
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
})
