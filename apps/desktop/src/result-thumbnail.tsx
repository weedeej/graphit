import { useEffect, useLayoutEffect, useState } from 'react'
import { loadThumbnail } from './preview-choices'
import type { PreviewChoice } from './result-preview'
import type { PreviewContent } from './result-source'
import './result-thumbnail.css'

// Inline thumbnails have no project origin. Install their policy before any
// untrusted markup, and keep scripts disabled for both kinds of thumbnail.
const thumbnailSource = `<!doctype html><meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
  <style>html { overflow: hidden !important }
  *, *::before, *::after { animation: none !important; transition: none !important }</style>`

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
    let url: string | undefined
    function release() {
      if (url) void window.graphit.closeBrowserPreview(url)
    }
    loadThumbnail(projectId, choice).then(value => {
      if (value.kind === 'html' && value.url !== undefined) {
        const location = URL.parse(value.url)
        if (location?.protocol !== 'graphit-preview:' || !location.host) {
          if (active) setIndex(index + 1)
          return
        }
        url = value.url
      }
      if (!active) return release()
      if (value.kind === 'image' && !value.url.startsWith('data:image/')) setIndex(index + 1)
      else setContent(value)
    }, () => { if (active) setIndex(index + 1) })
    return () => {
      active = false
      release()
    }
  }, [projectId, choice, index])

  // Revealing a thumbnail can change the chat's scroll height after the reply arrived.
  useLayoutEffect(() => {
    if (ready) onReady?.()
  }, [ready, onReady])

  if (!content) return null
  function failed() {
    setContent(undefined)
    setReady(false)
    setIndex(index + 1)
  }
  return (
    <div className="result-thumbnail" inert hidden={!ready}>
      {content.kind === 'html' ? (
        <iframe inert tabIndex={-1} title="Preview document" referrerPolicy="no-referrer"
          sandbox={content.url ? 'allow-same-origin' : ''} src={content.url}
          srcDoc={content.url ? undefined : thumbnailSource + content.html} onLoad={() => setReady(true)} onError={failed} />
      ) : (
        <img src={content.url} alt="Preview image" draggable={false} onLoad={() => setReady(true)} onError={failed} />
      )}
    </div>
  )
}
