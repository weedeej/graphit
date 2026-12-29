import { ChartColumn } from 'lucide-react'
import { ActivityDuration } from './activity-duration'
import { Status } from './canvas'
import { InspectorPopover } from './inspector-popover'
import type { CanvasDoc, UsageAttempt } from './shared'
import { chatUsage, nodeUsage, summarizeUsage } from './usage'
import './usage-inspector.css'

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 9 })
const statuses = { running: 'Running', completed: 'Completed', stopped: 'Stopped', failed: 'Failed' }

function tokens(value?: number) {
  return value?.toLocaleString('en-US') ?? 'Unknown'
}

function metadata(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : 'Unknown'
}

function models({ model, modelUsage }: UsageAttempt) {
  if (modelUsage === undefined) return metadata(model)
  if (!Array.isArray(modelUsage) || !modelUsage.length) return 'Unknown'
  return modelUsage.map(part => metadata(part?.model)).join(' → ')
}

function UsageGroup({ label, attempts, attempt }: {
  label: string
  attempts: UsageAttempt[]
  attempt?: UsageAttempt
}) {
  const usage = summarizeUsage(attempts)
  return (
    <div role="group" aria-label={label}>
      <div className="usage-head">
        <strong>{label}</strong>
        {attempt && <span>
          <Status event={attempt} />{statuses[attempt.status]}
          <ActivityDuration timing={attempt} active={attempt.status === 'running'} />
        </span>}
      </div>
      <dl>
        {attempt && <>
          <dt>Provider</dt><dd>{metadata(attempt.provider)}</dd>
          <dt>Model</dt><dd>{models(attempt)}</dd>
        </>}
        <dt>Total tokens</dt><dd>{tokens(usage.totalTokens)}</dd>
        <dt>Input tokens</dt><dd>{tokens(usage.inputTokens)}</dd>
        <dt className="usage-cached">Of which cached</dt><dd>{tokens(usage.cachedInputTokens)}</dd>
        <dt>Output tokens</dt><dd>{tokens(usage.outputTokens)}</dd>
        <dt>Standard API estimate</dt><dd>{usage.estimatedUsd === undefined ? 'Unknown' : usd.format(usage.estimatedUsd)}</dd>
      </dl>
    </div>
  )
}

function AttemptList({ attempts, turn }: { attempts: UsageAttempt[]; turn?: number }) {
  return attempts.map((attempt, index) => {
    const parts = ['Attempt ' + (index + 1)]
    if (turn !== undefined) parts.unshift('Turn ' + turn)
    if (attempt.stepIndex !== undefined) parts.push('Step ' + (attempt.stepIndex + 1))
    return <UsageGroup key={attempt.attemptId} label={parts.join(' · ')} attempts={[attempt]} attempt={attempt} />
  })
}

type NodeProps = { doc: CanvasDoc; nodeId: string }
type ChatProps = { turns: { usageAttempts?: UsageAttempt[] }[] }

function NodeUsage({ doc, nodeId }: NodeProps) {
  const { attempts, upstream, downstream } = nodeUsage(doc, nodeId)
  return <>
    <UsageGroup label="Node total" attempts={attempts} />
    {upstream && <UsageGroup label="Node + ancestors" attempts={upstream} />}
    {downstream && <UsageGroup label="Node + descendants" attempts={downstream} />}
    <AttemptList attempts={attempts} />
  </>
}

function ChatUsage({ turns }: ChatProps) {
  const { groups, total } = chatUsage(turns)
  return <>
    <UsageGroup label="Chat total" attempts={total} />
    {groups.map((attempts, index) => <AttemptList key={index} turn={index + 1} attempts={attempts} />)}
  </>
}

export function UsageButton(props: NodeProps | ChatProps) {
  return (
    <InspectorPopover label="Usage" icon={<ChartColumn />} className="usage-inspector">
      {'turns' in props ? <ChatUsage {...props} /> : <NodeUsage {...props} />}
    </InspectorPopover>
  )
}
