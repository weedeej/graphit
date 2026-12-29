import { Bot } from 'lucide-react'
import { ActivityDuration } from './activity-duration'
import { Close, NodeActivity } from './panels'
import type { SubagentActivity } from './subagent-activity'
import { AgentStatus, SubagentEntries } from './subagent-log'
import { SubagentWaveform } from './subagent-row'
import './subagent-inspector.css'

type Props = {
  agents: readonly SubagentActivity[]
  selected?: SubagentActivity
  select: (agent: SubagentActivity) => void
  close: () => void
}

function AgentLog({ agent }: { agent: SubagentActivity }) {
  return (
    <>
      <h3 className="activity-run">
        <AgentStatus agent={agent} />
        {agent.streaming && <SubagentWaveform />}
        <ActivityDuration timing={agent} active={agent.active} />
      </h3>
      <NodeActivity activity={agent.activity} label={agent.name + ' activity'} preservePosition>
        <SubagentEntries agent={agent} />
      </NodeActivity>
    </>
  )
}

export function SubagentInspector({ agents, selected, select, close }: Props) {
  const title = selected?.name ?? 'Subagents'
  return (
    <aside id="subagent-inspector" aria-label={title} data-streaming={selected?.streaming || undefined}
      className={'activity-panel subagent-inspector subagent ' + (selected?.state ?? 'running')}>
      <div className="inspector-head">
        <span className="inspector-icon" aria-hidden="true"><Bot /></span>
        <h2 tabIndex={-1}>{title}</h2>
        <Close onClick={close} />
      </div>
      {selected ? <AgentLog agent={selected} /> : (
        <ul className="subagent-list" aria-label={title}>
          {agents.map(agent => (
            <li key={agent.key}>
              <button type="button" className={'subagent ' + agent.state} aria-label={agent.name + ', ' + agent.label}
                data-node-id={agent.nodeId} data-subagent-key={agent.key} onClick={() => select(agent)}>
                <Bot aria-hidden="true" />
                <span className="subagent-name">{agent.name}</span>
                <AgentStatus agent={agent} />
                <ActivityDuration timing={agent} active={agent.active} variant="entry" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  )
}
