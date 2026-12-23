import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { ArrowUp, Workflow } from 'lucide-react'
import { chatPrompt, editDraft, insertMention, mentionQuery, type Draft } from './canvas-mentions'
import type { Document, Workspace } from './workspace'
import './chat-composer.css'

type ComposerProps = {
  input?: RefObject<HTMLTextAreaElement | null>
  workspace: Workspace
  projectId: string
  canvasName: (doc: Document, docs: Document[]) => string
  waiting: boolean
  send: (text: string, prompt: string) => void
}

export function ChatComposer({ input, workspace, projectId, canvasName, waiting, send }: ComposerProps) {
  const { activeId, documents, tabs } = workspace
  const [draft, setDraft] = useState<Draft>({ text: '', mentions: [] })
  const [caret, setCaret] = useState<number>()
  const [dismissed, setDismissed] = useState(false)
  const [composing, setComposing] = useState(false)
  const [highlight, setHighlight] = useState(0)
  const pendingCaret = useRef<number>(undefined)
  const selected = useRef<HTMLButtonElement>(null)
  const listId = useId()
  const mention = composing || dismissed || caret === undefined ? undefined : mentionQuery(draft, caret)
  const query = mention?.query.toLowerCase()
  const options = query === undefined ? [] : documents.filter(doc => doc.projectId === projectId)
    .map(doc => ({ id: doc.id, name: canvasName(doc, documents) }))
    .filter(({ name }) => name.toLowerCase().includes(query))
  const index = Math.min(highlight, options.length - 1)
  const active = options[index]

  useLayoutEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest' })
  }, [active?.id])

  useLayoutEffect(() => {
    if (pendingCaret.current === undefined) return
    input?.current?.setSelectionRange(pendingCaret.current, pendingCaret.current)
    pendingCaret.current = undefined
  }, [draft, input])

  function trackCaret(field: HTMLTextAreaElement, edited = false) {
    const next = field.selectionStart === field.selectionEnd ? field.selectionStart : undefined
    // React can report the same selection again after Escape or arrow keys.
    if (!edited && next === caret) return
    setCaret(next)
    setDismissed(false)
    setHighlight(0)
  }

  function pick({ id, name }: { id: string; name: string }) {
    if (!mention || caret === undefined) return
    const next = insertMention(draft, mention.start, caret, id, name)
    pendingCaret.current = next.caret
    setDraft(next.draft)
    setCaret(undefined)
  }

  function submit() {
    const text = draft.text.trim()
    if (!text || waiting) return
    send(text, chatPrompt(draft, documents, projectId))
    setDraft({ text: '', mentions: [] })
    setCaret(undefined)
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || composing) {
      event.stopPropagation()
      return
    }
    const { key } = event
    if (active && key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setDismissed(true)
      return
    }
    if (event.shiftKey) return
    if (active && (key === 'ArrowDown' || key === 'ArrowUp') && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      setHighlight((index + (key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
    } else if (key === 'Enter') {
      event.preventDefault()
      if (active) pick(active)
      else submit()
    }
  }

  return (
    <form onSubmit={event => { event.preventDefault(); submit() }}>
      {active && (
        <div id={listId} className="dropdown chat-canvases" role="listbox" aria-label="Canvases"
          onMouseDown={event => event.preventDefault()}>
          {options.map((option, i) => (
            <button key={option.id} type="button" role="option" id={listId + '-' + i} title={option.name}
              ref={i === index ? selected : undefined} aria-selected={i === index} tabIndex={-1}
              onMouseMove={() => setHighlight(i)} onClick={() => pick(option)}>
              <Workflow /><span className="canvas-name">{option.name}</span>
              {option.id === activeId && <span className="current">Current</span>}
              {tabs.includes(option.id) && <span className="in-tabs">In tabs</span>}
            </button>
          ))}
        </div>
      )}
      <textarea ref={input} aria-label="Message" placeholder="Message" rows={1} value={draft.text}
        aria-autocomplete="list" aria-controls={active ? listId : undefined}
        aria-activedescendant={active ? listId + '-' + index : undefined}
        onChange={({ currentTarget: field }) => {
          setDraft(editDraft(draft, field.value, field.selectionStart))
          trackCaret(field, true)
        }}
        onSelect={event => trackCaret(event.currentTarget)}
        onFocus={event => trackCaret(event.currentTarget)}
        onBlur={() => setCaret(undefined)}
        onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
        onKeyDown={keyDown} />
      <button className="run" title="Send message" aria-label="Send message" disabled={waiting || !draft.text.trim()}>
        <ArrowUp />
      </button>
    </form>
  )
}
