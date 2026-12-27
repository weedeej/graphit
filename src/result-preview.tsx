import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { Crosshair, Eye, Minus, MousePointer2, Plus, SquareDashed, Trash2, X } from 'lucide-react'
import type { BrowserPreview } from './browser-preview'
import { PreviewSurface, type PreviewMark } from './preview-surface'
import type { PreviewNote, PreviewTarget, ResultNote } from './result-evidence'
import { useSelectionSteering } from './selection-steering'
import { message } from './workspace'
import './result-preview.css'

export type PreviewChoice = { source: string; html?: string }
type Props = {
  projectId: string
  resultSource: string
  choice: PreviewChoice
  notes: ResultNote[]
  saveNotes: (notes: ResultNote[]) => Promise<void>
  close: () => void
}

async function snapshotOf(source: string, content: BrowserPreview) {
  // Hash the snapshot sent to the surface, never a second read of a mutable file.
  const bytes = new TextEncoder().encode(content.kind === 'html' ? content.html : content.url)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const revision = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  return { content, preview: { source, revision } }
}

export function useBrowserPreview(projectId: string, { source, html }: PreviewChoice) {
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof snapshotOf>>>()
  const [loadError, setLoadError] = useState('')

  useEffect(() => {
    let active = true
    let opened: BrowserPreview | undefined
    function release() {
      if (opened?.kind === 'html') void window.graphit.closeBrowserPreview(opened.url)
      opened = undefined
    }
    async function open() {
      opened = await window.graphit.openBrowserPreview(projectId, source, html)
      if (!active) return release()
      if (opened.kind === 'html') {
        const url = URL.parse(opened.url)
        if (url?.protocol !== 'graphit-preview:' || !url.host) throw new Error('Could not display this preview.')
      }
      const result = await snapshotOf(source, opened)
      if (active) setSnapshot(result)
    }
    setSnapshot(undefined)
    setLoadError('')
    open().catch(e => {
      release()
      if (active) setLoadError(message(e))
    })
    return () => {
      active = false
      release()
    }
  }, [projectId, source, html])

  return { snapshot, loadError }
}

// Match the canvas zoom controls.
const minZoom = 0.1
const maxZoom = 2.5
const step = 1.2

export function ResultPreview({ projectId, resultSource, choice, notes, saveNotes, close }: Props) {
  const { source } = choice
  const dialog = useRef<HTMLDialogElement>(null)
  const review = useSelectionSteering(projectId)
  const steerButton = useRef<HTMLButtonElement>(null)
  const [drag, setDrag] = useState<{ target: Promise<PreviewTarget | undefined>; pointerId: number; over: boolean }>()
  const [mark, setMark] = useState<PreviewMark>()
  const { snapshot, loadError } = useBrowserPreview(projectId, choice)
  const [mode, setMode] = useState<'view' | PreviewTarget['kind']>('view')
  const [zoom, setZoom] = useState(1)
  const [draft, setDraft] = useState<{ target: PreviewTarget; value: string }>()
  const [shown, setShown] = useState<PreviewNote>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  function selectMode(next: typeof mode, note?: PreviewNote) {
    setDrag(undefined)
    setMode(next)
    setShown(note)
    setError('')
  }

  function cancelDraft() {
    setDraft(undefined)
    setError('')
  }

  async function save(next: ResultNote[], note?: PreviewNote) {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      await saveNotes(next)
      setDraft(undefined)
      setShown(note)
    } catch (e) {
      setError(message(e))
    } finally {
      setSaving(false)
    }
  }

  const feedback = notes.filter((note): note is PreviewNote => 'preview' in note && note.preview.source === source)
  const selected = shown && feedback.includes(shown) && shown.preview.revision === snapshot?.preview.revision ? shown : undefined
  const target = draft?.target ?? selected?.target
  const locked = saving || !!draft

  function steer(target: PreviewTarget, note?: string) {
    if (!snapshot || saving) return
    review({ kind: 'preview', source: resultSource, preview: snapshot.preview, target, note: note?.trim() || undefined })
  }

  function overSteer(event: PointerEvent) {
    // The surface retains pointer capture outside the preview page.
    return !!steerButton.current?.contains(document.elementFromPoint(event.clientX, event.clientY))
  }

  function cancelDrag(event: PointerEvent) {
    if (drag?.pointerId === event.pointerId) setDrag(undefined)
  }

  return createPortal(
    <dialog className="codex-dialog result-preview" aria-label="Result preview" ref={dialog}
      onMouseDown={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
      onPointerMove={event => {
        if (drag?.pointerId !== event.pointerId) return
        const over = overSteer(event)
        if (over !== drag.over) setDrag({ ...drag, over })
      }}
      onPointerUp={event => {
        if (drag?.pointerId !== event.pointerId) return
        setDrag(undefined)
        if (overSteer(event)) void drag.target.then(target => {
          if (target && dialog.current?.open) steer(target)
        })
      }}
      onLostPointerCapture={cancelDrag} onPointerCancel={cancelDrag}
      onCancel={event => {
        event.preventDefault()
        if (saving) return
        if (drag) selectMode('view')
        else if (draft) cancelDraft()
        else close()
      }}>
      <div className="preview-controls">
        <strong title={source} dir="ltr">{source}</strong>
        {snapshot && <>
          {(mode === 'element' || target) && (
            <button className="preview-steer" ref={steerButton}
              title={target ? 'Steer' : 'Drag an element here to steer'}
              data-drop={mode === 'element' ? (drag?.over ? 'over' : 'ready') : undefined}
              disabled={saving || !mark || mark.target !== target}
              onClick={() => {
                if (mark && mark.target === target) steer(mark.visible, draft?.value ?? selected?.note)
              }}>
              <Crosshair /> Steer
            </button>
          )}
          <button disabled={locked} aria-pressed={mode === 'view'} onClick={() => selectMode('view')}>
            <Eye /> View
          </button>
          {snapshot.content.kind === 'html' && (
            <button disabled={locked} aria-pressed={mode === 'element'} onClick={() => selectMode('element')}>
              <MousePointer2 /> Select element
            </button>
          )}
          <button disabled={locked} aria-pressed={mode === 'region'} onClick={() => selectMode('region')}>
            <SquareDashed /> Mark region
          </button>
          <i />
          <button title="Zoom out" aria-label="Zoom out" disabled={zoom <= minZoom}
            onClick={() => setZoom(Math.max(minZoom, zoom / step))}><Minus /></button>
          <button title="Fit preview" aria-label="Fit preview" className="percentage"
            onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
          <button title="Zoom in" aria-label="Zoom in" disabled={zoom >= maxZoom}
            onClick={() => setZoom(Math.min(maxZoom, zoom * step))}><Plus /></button>
          <i />
        </>}
        <button title="Close preview" aria-label="Close preview" disabled={saving} onClick={close}><X /></button>
      </div>
      {snapshot ? (
        <PreviewSurface content={snapshot.content} mode={mode} zoom={zoom} target={target} mark={mark} onMark={setMark}
          onElementPress={(target, pointerId) => setDrag({ target, pointerId, over: false })}
          onSelect={target => {
            if (locked) return
            selectMode('view')
            setDraft({ target, value: '' })
          }} />
      ) : loadError ? <div role="alert">{loadError}</div> : <div role="status">Loading…</div>}
      {error && <div role="alert">{error}</div>}
      {draft && snapshot ? (
        <div className="preview-editor">
          <textarea autoFocus aria-label="Feedback" placeholder="Feedback" disabled={saving}
            value={draft.value} onChange={event => setDraft({ ...draft, value: event.target.value })} />
          <button disabled={saving} onClick={cancelDraft}>Cancel</button>
          <button className="run" disabled={saving || !draft.value.trim()} onClick={() => {
            const note = { preview: snapshot.preview, target: draft.target, note: draft.value.trim() }
            void save([...notes, note], note)
          }}>Save feedback</button>
        </div>
      ) : feedback.length > 0 && (
        <ul className="preview-feedback">
          {feedback.map((note, index) => (
            <li key={index}>
              {note.preview.revision === snapshot?.preview.revision ? (
                <button aria-label="Show feedback" aria-description={note.note} aria-pressed={selected === note}
                  autoFocus={selected === note} disabled={saving} onClick={() => selectMode('view', note)}>
                  {note.target.kind === 'element' ? <MousePointer2 /> : <SquareDashed />}
                  <span>{note.note}</span>
                </button>
              ) : (
                <div>
                  {snapshot && <strong role="status">Stale feedback</strong>}
                  <span>{note.note}</span>
                </div>
              )}
              <button title="Delete feedback" aria-label="Delete feedback" aria-description={note.note} disabled={saving}
                onClick={event => { if (event.detail <= 1) void save(notes.toSpliced(notes.indexOf(note), 1)) }}><Trash2 /></button>
            </li>
          ))}
        </ul>
      )}
    </dialog>,
    document.body,
  )
}
