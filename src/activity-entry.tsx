import { Check, CircleAlert, LoaderCircle, SquareTerminal } from 'lucide-react'
import { AgentReply } from './agent-reply'
import { FailedCheckAction } from './result-actions'
import type { Activity } from './shared'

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
