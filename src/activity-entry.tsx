import { memo, useLayoutEffect, useRef, type UIEvent } from 'react'
import { Check, CircleAlert, LoaderCircle, SquareTerminal } from 'lucide-react'
import { AgentReply } from './agent-reply'
import { FailedCheckAction } from './result-actions'
import type { Activity, Progress } from './shared'

export function useActivityFeed(activity: readonly Activity[], progress?: readonly Progress[]) {
  const ref = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    const element = ref.current
    if (element && follow.current) element.scrollTop = element.scrollHeight
  }, [activity, progress])

  function onScroll({ currentTarget }: UIEvent<HTMLDivElement>) {
    follow.current = currentTarget.scrollTop + currentTarget.clientHeight >= currentTarget.scrollHeight - 1
  }

  return { ref, onScroll }
}

type ActivityEntryProps = {
  item: Omit<Activity, 'nodeId'>
  active: boolean
} & ({ projectId: string; source: string } | { projectId?: never; source?: never })

export const ActivityEntry = memo(function ActivityEntry({ item, active, projectId, source }: ActivityEntryProps) {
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
      {item.status === 'failed' && projectId !== undefined && (
        <FailedCheckAction projectId={projectId} source={source} text={item.text} draftKey={item} />
      )}
    </>
  )
})
