import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { selectedPins, type ContextLinks } from './node-context'
import { startNodeId } from './plan'
import { copiesSensitiveValue, looksSensitive, pinsFor } from './project-pins'
import { canvasName } from './shared'
import { selectionMessage, type SteeringSelection } from './steering-selection'
import { message, type Workspace } from './workspace'
import './selection-steering.css'

type Review = { projectId: string; selection: SteeringSelection }
type ChatTarget = { projectId: string; chatId: string; steerId: string; context?: ContextLinks }
type Target = { steerId: string; label: string; detail: string }
const ReviewContext = createContext<{
  open: (request: Review) => void
  register: (chat: ChatTarget) => () => void
} | null>(null)

export function useSelectionSteering(projectId: string) {
  const { open } = useContext(ReviewContext)!
  return useCallback((selection: SteeringSelection) => open({ projectId, selection }), [open, projectId])
}

// Quick Chat already tracks the current turn, including restored and minimized chats.
export function useChatSteeringTarget(projectId: string, chatId: string, steerId?: string, context?: ContextLinks) {
  const { register } = useContext(ReviewContext)!
  useLayoutEffect(() => {
    if (steerId) return register({ projectId, chatId, steerId, context })
  }, [register, projectId, chatId, steerId, context])
}

export function selectionSensitivity(output: string, quote: string) {
  return { sensitive: copiesSensitiveValue(output, quote), sensitiveSource: looksSensitive(output) ? output : undefined }
}

function targetsFor({ projectId, selection }: Review, { documents, prompts }: Workspace, chats: ChatTarget[]) {
  const pin = selection.kind === 'pin' && selection.pin
  const eligible = (context?: ContextLinks, canvasId?: string, nodeId?: string) =>
    !pin || selectedPins(pinsFor({ pins: [pin] }, canvasId, nodeId), context).length > 0
  const targets: Target[] = []
  for (const doc of documents) {
    if (doc.projectId !== projectId || !doc.busy || doc.stopping) continue
    for (const { nodeId, status, steerId } of doc.progress) {
      if (!steerId || status !== 'running') continue
      if (prompts.some(p => p.canvasId === doc.id && p.nodeId === nodeId)) continue
      const node = doc.graph.nodes.find(n => n.id === nodeId)
      if (!node || node.pending || node.rejected || !eligible(node.context, doc.id, nodeId)) continue
      const name = node.title.trim() || (nodeId === startNodeId(doc.graph) ? 'Start Node' : 'Untitled node')
      const label = (canvasName(doc, documents) + ' · ' + name).replace(/\s+/g, ' ')
      targets.push({ steerId, label, detail: doc.id + ' · ' + nodeId })
    }
  }
  for (const chat of chats) {
    if (chat.projectId === projectId && eligible(chat.context)) {
      targets.push({ steerId: chat.steerId, label: 'Quick Chat', detail: chat.chatId })
    }
  }
  return targets.map(({ steerId, label, detail }) => ({
    steerId, label: targets.some(t => t.label === label && t.steerId !== steerId) ? label + ' · ' + detail : label,
  }))
}

export function SelectionSteering({ workspace, children }: { workspace: Workspace; children: ReactNode }) {
  const [review, setReview] = useState<Review>()
  const [chats, setChats] = useState<ChatTarget[]>([])
  const context = useMemo(() => ({
    open: setReview,
    register(chat: ChatTarget) {
      setChats(prev => [...prev, chat])
      return () => setChats(prev => prev.filter(target => target !== chat))
    },
  }), [])

  return (
    <ReviewContext.Provider value={context}>
      {children}
      {review && <ReviewDialog selection={review.selection} targets={targetsFor(review, workspace, chats)}
        close={() => setReview(undefined)} />}
    </ReviewContext.Provider>
  )
}

type DialogProps = {
  selection: SteeringSelection
  targets: ReturnType<typeof targetsFor>
  close: () => void
}

function ReviewDialog({ selection, targets, close }: DialogProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const original = selection.kind === 'preview' ? selection.note : selection.quote
  const redacted = selection.sensitive || looksSensitive(original ?? '')
  const source = (selection.kind !== 'preview' && selection.sensitiveSource) || (redacted ? original : undefined)
  const hidden = selection.sensitive && original?.trim()
  const [quote, setQuote] = useState(redacted ? '' : original ?? '')
  const [guidance, setGuidance] = useState('')
  const [steerId, setSteerId] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  // A new turn can have exactly the same node and title as an expired one.
  const target = targets.find(t => t.steerId === steerId)
  const edited = selection.kind === 'preview' ? { ...selection, note: quote } : { ...selection, quote }
  const outgoing = selectionMessage(edited, guidance)
  const sensitive = looksSensitive(outgoing) || (redacted && !quote.trim()) ||
    (!!hidden && (quote.includes(hidden) || guidance.includes(hidden))) ||
    (!!source && (copiesSensitiveValue(source, quote) || copiesSensitiveValue(source, guidance)))
  const disabled = sending || !target || sensitive || !guidance.trim() || (selection.kind !== 'preview' && !quote.trim())
  const warning = sensitive ? 'Remove credentials and secrets before sending.'
    : steerId && !target && !sending ? 'That turn is unavailable. Choose a target again.' : error

  async function send() {
    if (disabled || !target) return
    setSending(true)
    setError('')
    try {
      await window.graphit.steer(target.steerId, outgoing, [])
      close()
    } catch (e) {
      setError(message(e))
      setSending(false)
    }
  }

  return createPortal(
    <dialog ref={dialog} className="codex-dialog selection-steering" aria-label="Steer agent"
      onPointerDown={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); if (!sending) close() }}>
      <h2>Steer agent</h2>
      <div className="steering-review">
        <div className="steering-fields">
          <label>Target
            <select value={target?.steerId ?? ''} title={target?.label} disabled={sending || !targets.length}
              onChange={event => { setSteerId(event.target.value); setError('') }}>
              <option disabled value="">{targets.length ? 'Choose target' : 'No running targets'}</option>
              {targets.map(t => <option key={t.steerId} value={t.steerId}>{t.label}</option>)}
            </select>
          </label>
          {original !== undefined && <label>Selection
            <textarea value={quote} disabled={sending} autoComplete="off" spellCheck={false}
              onChange={event => { setQuote(event.target.value); setError('') }} />
          </label>}
          <label>Guidance
            <textarea value={guidance} disabled={sending} autoComplete="off"
              onChange={event => { setGuidance(event.target.value); setError('') }} />
          </label>
        </div>
        <div className="steering-message">
          <strong>Message</strong>
          <pre className="output" aria-label="Message" tabIndex={0}>{sensitive ? '' : outgoing}</pre>
        </div>
      </div>
      {warning && <div role="alert">{warning}</div>}
      <footer>
        <button disabled={sending} onClick={close}>Cancel</button>
        <button className="run" disabled={disabled} onClick={event => { if (event.detail <= 1) void send() }}>
          {sending ? 'Sending…' : 'Send guidance'}
        </button>
      </footer>
    </dialog>,
    document.body,
  )
}
