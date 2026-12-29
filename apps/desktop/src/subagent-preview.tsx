import { Bot } from 'lucide-react'
import type { Ref } from 'react'
import { ActivityDuration } from './activity-duration'
import { ActivityFeed } from './activity-entry'
import type { SubagentActivity } from './subagent-activity'
import { AgentStatus, SubagentEntries } from './subagent-log'
import { SubagentWaveform } from './subagent-row'
import './canvas-preview.css'

type Props = {
  ref: Ref<HTMLDivElement>
  id: string
  agent: SubagentActivity
}

export function SubagentPreview({ ref, id, agent }: Props) {
  // The live note follows the four most recent records in the compact view.
  const liveNote = agent.streaming && agent.activity.at(-1)?.kind === 'commentary'
  const recent = agent.activity.slice(liveNote ? -5 : -4)
  return (
    <div ref={ref} id={id} role="tooltip" data-streaming={agent.streaming || undefined}
      className={'canvas-preview subagent-preview subagent ' + agent.state}>
      <div className="subagent-preview-head">
        <Bot aria-hidden="true" />
        <h3 className="subagent-name">{agent.name}</h3>
        {agent.streaming && <SubagentWaveform />}
      </div>
      <div className="canvas-preview-summary">
        <AgentStatus agent={agent} />
        <ActivityDuration timing={agent} active={agent.active} />
      </div>
      <ActivityFeed className="canvas-preview-excerpt" activity={recent}>
        <SubagentEntries agent={agent} entries={recent} />
      </ActivityFeed>
    </div>
  )
}
