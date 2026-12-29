import { useEffect, useState } from 'react'
import { Bot } from 'lucide-react'
import { width } from './layout'
import { Status } from './status'
import type { SubagentActivity } from './subagent-activity'
import type { SubagentLayout } from './subagent-layout'
import './subagent-row.css'

type Props = {
  agents: readonly SubagentActivity[]
  parentName: string
  layout: SubagentLayout
  selectedKey?: string
  expanded: boolean
  onSelect: (agent: SubagentActivity) => void
  onShowAll: () => void
}

export function SubagentWaveform() {
  return <span className="subagent-waveform" role="img" aria-label="Streaming"><i /><i /><i /><i /></span>
}

function Branches({ slots }: { slots: number }) {
  const center = width / 2
  const pitch = width / slots
  const left = pitch / 2
  const right = width - left
  let path = `M${center} 0V41`
  if (slots > 1) {
    path = `M${center} 0V20 M${left} 41V31Q${left} 20 ${left + 11} 20H${right - 11}Q${right} 20 ${right} 31V41`
    for (let i = 1; i < slots - 1; i++) path += ` M${left + i * pitch} 20V41`
  }
  return <svg className="subagent-branches" aria-hidden="true" viewBox={`0 0 ${width} 40`} preserveAspectRatio="none">
    <path d={path} />
  </svg>
}

export function SubagentRow({
  agents, parentName, layout: { placement, capacity }, selectedKey, expanded, onSelect, onShowAll,
}: Props) {
  const visible = agents.slice(0, agents.length > capacity ? capacity - 1 : capacity)
  const hidden = agents.slice(visible.length)
  const last = visible.length - 1
  // Keep the promoted button mounted when the inspector closes so it retains focus.
  const [promoted, setPromoted] = useState<string>()
  const promotion = selectedKey && hidden.length && last >= 0 && agents.findIndex(agent => agent.key === selectedKey) >= last
    ? selectedKey : undefined
  useEffect(() => {
    if (promotion) setPromoted(promotion)
  }, [promotion])
  if (!agents.length) return null
  const index = hidden.findIndex(agent => agent.key === (promotion ?? promoted))
  if (last >= 0 && index >= 0) [visible[last], hidden[index]] = [hidden[index], visible[last]]

  const alert = hidden.find(agent => agent.state === 'failed') ?? hidden.find(agent => agent.state === 'waiting')
    ?? hidden.find(agent => agent.state === 'blocked')
  const label = parentName + ' subagents'
  return (
    <div className={'subagent-row nodrag nopan nokey ' + placement} role="group" aria-label={label}
      onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}
      onKeyDown={event => { if (event.key !== 'Escape') event.stopPropagation() }}>
      {placement === 'outside' && <Branches slots={Math.min(agents.length, capacity)} />}
      {visible.map(agent => (
        <button key={agent.key} data-subagent-key={agent.key} type="button" className={'subagent-robot subagent ' + agent.state}
          aria-label={agent.name + ', ' + agent.label} aria-description={agent.streaming ? 'Streaming' : undefined}
          aria-controls={selectedKey === agent.key ? 'subagent-inspector' : undefined}
          aria-pressed={selectedKey === agent.key} onClick={() => onSelect(agent)}>
          <Bot aria-hidden="true" />
          {agent.streaming && !expanded && selectedKey !== agent.key ? <SubagentWaveform />
            : <Status state={agent.state} streaming={agent.streaming} decorative={!agent.streaming} />}
        </button>
      ))}
      {!!hidden.length && (
        <button type="button" className="subagent-more" aria-label={'Show all ' + label}
          aria-controls={expanded ? 'subagent-inspector' : undefined}
          aria-expanded={expanded} aria-description={alert?.label} onClick={onShowAll}>
          +{hidden.length}
          {alert && <Status state={alert.state} decorative />}
        </button>
      )}
    </div>
  )
}
