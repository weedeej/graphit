import { useMemo } from 'react'
import { AgentReply } from './agent-reply'
import { previewChoices } from './preview-choices'
import { ResultThumbnail } from './result-thumbnail'
import type { Progress } from './shared'
import './node-result-preview.css'

export function nodeResultPreviewText(event?: Progress) {
  return event?.status === 'completed' && event.output?.trim() ? event.output : undefined
}

export function NodeResultPreview({ event, projectId }: { event?: Progress; projectId: string }) {
  const text = nodeResultPreviewText(event)
  const choices = useMemo(() => text ? previewChoices(text) : [], [text])
  if (!text) return null
  return (
    <div className="node-result-preview">
      <AgentReply text={text} />
      {choices.length > 0 && <ResultThumbnail key={projectId + '\n' + event?.nodeId + '\n' + text}
        projectId={projectId} choices={choices} />}
    </div>
  )
}
