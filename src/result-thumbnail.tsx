import { useEffect, useLayoutEffect, useState } from 'react'
import { loadPreviewChoice } from './preview-choices'
import { PreviewMedia } from './preview-surface'
import type { PreviewChoice } from './result-preview'
import type { PreviewContent } from './result-source'
import './result-thumbnail.css'

// The parent keys this view by result. Try candidates in discovery order
// and leave the text at full width until a thumbnail actually renders.
export function ResultThumbnail({ projectId, choices, onReady }: {
  projectId: string
  choices: PreviewChoice[]
  onReady?: () => void
}) {
  const [index, setIndex] = useState(0)
  const [content, setContent] = useState<PreviewContent>()
  const [ready, setReady] = useState(false)
  const choice = choices[index]

  useEffect(() => {
    if (!choice) return
    let active = true
    loadPreviewChoice(projectId, choice).then(value => {
      if (!active) return
      if (value.kind === 'image' && !value.url.startsWith('data:image/')) setIndex(index + 1)
      else setContent(value)
    }, () => { if (active) setIndex(index + 1) })
    return () => { active = false }
  }, [projectId, choice, index])

  // Revealing a thumbnail can change the chat's scroll height after the reply arrived.
  useLayoutEffect(() => {
    if (ready) onReady?.()
  }, [ready, onReady])

  if (!content) return null
  return (
    <div className="result-thumbnail" inert hidden={!ready}>
      <PreviewMedia content={content} onReady={() => setReady(true)} onError={() => {
        setContent(undefined)
        setReady(false)
        setIndex(index + 1)
      }} />
    </div>
  )
}
