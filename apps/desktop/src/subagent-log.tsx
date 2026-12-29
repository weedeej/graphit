import { ActivityEntry } from './activity-entry'
import { Status } from './status'
import type { SubagentActivity } from './subagent-activity'

export function AgentStatus({ agent }: { agent: SubagentActivity }) {
  return <span className="subagent-status"><Status state={agent.state} decorative />{agent.label}</span>
}

export function SubagentEntries({ agent, entries = agent.activity }: {
  agent: SubagentActivity
  entries?: SubagentActivity['activity']
}) {
  return entries.map(item => (
    <div key={item.id} className={'activity-item subagent ' + item.state}>
      <ActivityEntry item={item} live={agent.active} active={agent.active && agent.state === 'running'} />
    </div>
  ))
}
