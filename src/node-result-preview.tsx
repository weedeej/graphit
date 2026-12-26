import { AgentReply } from './agent-reply'
import type { Progress } from './shared'
import './node-result-preview.css'

export function nodeResultPreviewText(event?: Progress) {
  return event?.status === 'completed' && event.output?.trim() ? event.output : undefined
}

export function NodeResultPreview({ event }: { event?: Progress }) {
  const text = nodeResultPreviewText(event)
  if (!text) return null
  return (
    <div className="node-result-preview">
      <AgentReply text={text} />
    </div>
  )
}
