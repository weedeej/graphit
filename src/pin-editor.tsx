import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Crosshair, Pencil, Pin, PinOff, X } from 'lucide-react'
import { PinOptions } from './pin-options'
import { startNodeId } from './plan'
import { copiesSensitiveValue, type PinDraft, type PinOrigin, type PinSource, type ProjectPin } from './project-pins'
import { selectionSensitivity, useSelectionSteering } from './selection-steering'
import { canvasName, type CanvasDoc } from './shared'
import { message } from './workspace'
import './pin-editor.css'

function PinDialog({ title, close, children }: { title: string; close?: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    element.querySelector('textarea')?.focus()
    return () => element.close()
  }, [])

  // Keep toolbar styling and its selection-preserving mouse handler out of the editor.
  return createPortal(
    <dialog ref={dialog} className="codex-dialog pin-dialog" aria-label={title}
      onMouseDown={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); close?.() }}>
      <h2>{title}</h2>
      {children}
    </dialog>,
    document.body,
  )
}

function Source({ origin, label }: { origin: PinSource; label: string }) {
  const ids = 'chatId' in origin ? [origin.chatId] : [origin.canvasId, origin.nodeId]
  const choice = origin.fieldIndex === undefined ? '' : 'Question ' + origin.requestId + ' · Field ' + (origin.fieldIndex + 1)
  return (
    <div className="pin-source" title={[...ids, origin.attemptId, choice].filter(Boolean).join(' · ')}>
      {origin.requestId === undefined ? 'Result' : 'Choice'} · {label}
    </div>
  )
}

type EditorProps = {
  mode: 'create' | 'edit' | 'retire'
  origin: PinSource
  label: string
  initial: PinDraft
  output?: string
  close: () => void
  save: (draft: PinDraft) => Promise<void>
  steer?: (quote: string) => void
}

function PinEditor({ mode, origin, label, initial, output = '', close, save, steer }: EditorProps) {
  const [draft, setDraft] = useState<PinDraft>(() => ({
    kind: initial.kind, scope: initial.scope, text: copiesSensitiveValue(output, initial.text) ? '' : initial.text,
  }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const retiring = mode === 'retire'
  const sensitive = copiesSensitiveValue(output, draft.text || initial.text)
  const title = retiring ? 'Retire pin' : mode === 'edit' ? 'Edit pin' : 'Pin result'
  const confirm = retiring ? 'Confirm retirement' : mode === 'edit' ? 'Save changes' : 'Confirm pin'

  async function submit() {
    if (busy || !draft.text.trim() || sensitive) return
    setBusy(true)
    try {
      await save({ ...draft, text: draft.text.trim() })
      close()
    } catch (e) {
      setError(message(e))
      setBusy(false)
    }
  }

  return (
    <PinDialog title={title} close={busy ? undefined : close}>
      <div className="pin-body">
        <Source origin={origin} label={label} />
        {retiring ? <div className="output">{draft.text}</div> : (
          <fieldset disabled={busy}>
            <PinOptions kind={draft.kind} scope={draft.scope} chat={'chatId' in origin}
              onChange={options => setDraft({ ...draft, ...options })} />
            <textarea aria-label="Pin text" value={draft.text} autoComplete="off"
              onChange={event => setDraft({ ...draft, text: event.target.value })} />
          </fieldset>
        )}
        {sensitive ? <div role="alert">Remove credentials and secrets before pinning.</div>
          : error && <div role="alert">{error}</div>}
      </div>
      <footer>
        {steer && draft.scope === 'project' && (
          <button type="button" className="pin-steer" aria-haspopup="dialog" disabled={busy || !draft.text.trim() || sensitive}
            onClick={() => steer(draft.text)}><Crosshair />Steer once</button>
        )}
        <button disabled={busy} onClick={close}>Cancel</button>
        <button className={retiring ? 'stop' : 'run'} disabled={busy || !draft.text.trim() || sensitive}
          onClick={event => { if (event.detail <= 1) void submit() }}>{confirm}</button>
      </footer>
    </PinDialog>
  )
}

type Result = { projectId: string; origin: PinOrigin; text: string; source: string }

export function PinResultButton({ passage, disabled, ...result }: Result & { passage: () => string; disabled: boolean }) {
  const [review, setReview] = useState<Result & { quote: string }>()
  const steer = useSelectionSteering(result.projectId)
  return (
    <>
      <button type="button" title="Pin result" aria-label="Pin result" aria-haspopup="dialog" disabled={disabled}
        onClick={() => setReview({ ...result, quote: passage() })}><Pin /></button>
      {review && <PinEditor mode="create" origin={review.origin} label={review.source} output={review.text}
        initial={{ kind: 'decision', scope: 'project', text: review.quote }} close={() => setReview(undefined)}
        steer={quote => {
          setReview(undefined)
          steer({ kind: 'result', source: review.source, quote, ...selectionSensitivity(review.text, quote) })
        }}
        save={draft => window.graphit.pinResult(review.projectId, review.origin, review.text, draft)} />}
    </>
  )
}

export function sourceName(source: PinSource, canvases: CanvasDoc[]) {
  if ('chatId' in source) return 'Quick Chat · Turn ' + source.turn
  const doc = canvases.find(canvas => canvas.id === source.canvasId)
  const node = doc?.graph.nodes.find(node => node.id === source.nodeId)
  const name = !node || !doc ? source.nodeId : node.title.trim() ||
    (node.id === startNodeId(doc.graph) ? 'Start Node' : 'Untitled node')
  return (doc ? canvasName(doc, canvases) : source.canvasId) + ' · ' + name
}

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

type Management = { projectId: string; title: string; canvases: CanvasDoc[] }
type Selection = { mode: 'edit' | 'retire'; pin: ProjectPin }

export function useProjectPins(projectId: string) {
  const [pins, setPins] = useState<ProjectPin[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    // A change can arrive before the initial list request returns.
    let initial = true
    const unsubscribe = window.graphit.onPinsChanged?.((id, next) => {
      if (id !== projectId) return
      initial = false
      setPins(next)
      setError('')
    })
    window.graphit.listPins(projectId).then(next => {
      if (initial) setPins(next)
    }).catch(e => { if (initial) setError(message(e)) })
    return () => {
      initial = false
      unsubscribe?.()
    }
  }, [projectId])
  return { pins, error }
}

function PinList({ projectId, title, canvases, select, close }: Management & {
  select: (selection: Selection) => void
  close: () => void
}) {
  const { pins, error } = useProjectPins(projectId)
  const review = useSelectionSteering(projectId)

  return (
    <PinDialog title={title} close={close}>
      <button className="pin-close" onClick={close} title="Close project pins" aria-label="Close project pins"><X /></button>
      <div className="pin-body">
        {error ? <div role="alert">{error}</div> : !pins ? <div role="status">Loading…</div>
          : !pins.length ? <div role="status">No project pins</div> : (
            <ul>
              {pins.map(pin => (
                <li key={pin.id}>
                  <div className="pin-actions">
                    <strong>{capitalize(pin.kind)}</strong>
                    <span>{capitalize(pin.scope)}</span>
                    <button type="button" title="Steer with pin" aria-label="Steer with pin" aria-haspopup="dialog"
                      onClick={() => {
                        close()
                        review({ kind: 'pin', source: sourceName(pin.source, canvases), quote: pin.text, pin })
                      }}><Crosshair /></button>
                    <button title="Edit pin" aria-label="Edit pin" onClick={() => select({ mode: 'edit', pin })}><Pencil /></button>
                    <button title="Retire pin" aria-label="Retire pin" onClick={() => select({ mode: 'retire', pin })}><PinOff /></button>
                  </div>
                  <div className="output">{pin.text}</div>
                  <Source origin={pin.source} label={sourceName(pin.source, canvases)} />
                </li>
              ))}
            </ul>
          )}
      </div>
    </PinDialog>
  )
}

export function ProjectPinsButton({ projectId, title, canvases }: Management) {
  const [view, setView] = useState<'list' | Selection>()
  return (
    <>
      <button title="Project pins" aria-label={title} aria-haspopup="dialog" onClick={() => setView('list')}><Pin /></button>
      {view === 'list' ? <PinList projectId={projectId} title={title} canvases={canvases}
        select={setView} close={() => setView(undefined)} /> : view && (
          <PinEditor mode={view.mode} initial={view.pin} origin={view.pin.source}
            label={sourceName(view.pin.source, canvases)} close={() => setView('list')}
            save={draft => window.graphit.changePin(projectId, view.pin.id, view.pin.revision,
              view.mode === 'retire' ? null : draft)} />
        )}
    </>
  )
}
