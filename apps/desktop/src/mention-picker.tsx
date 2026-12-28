import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from 'react'
import { PanelTop, Workflow } from 'lucide-react'
import { editDraft, insertMention, mentionQuery, type Draft } from './canvas-mentions'
import { referenceChoices } from './node-inputs'
import { startNodeId } from './plan'
import type { Document, Workspace } from './workspace'
import './mention-picker.css'

export type MentionSource = {
  workspace: Pick<Workspace, 'activeId' | 'documents' | 'tabs'>
  projectId: string
  canvasName: (doc: Document, docs: Document[]) => string
}

type Option = { id: string; nodeId?: string; name: string; context: string; instruction?: string }

export function mentionOptions({ workspace: { activeId, documents }, projectId, canvasName }: MentionSource,
  query: string, excludeNodeId?: string) {
  const canvases: Option[] = []
  const nodes: Option[] = []
  for (const { doc, nodes: available } of referenceChoices(documents, projectId, activeId, excludeNodeId)) {
    const { id, graph } = doc
    const canvas = canvasName(doc, documents).replace(/[\r\n]+/g, ' ')
    if (canvas.toLowerCase().includes(query)) canvases.push({ id, name: canvas, context: '' })
    let start = graph.startId
    for (const node of available) {
      let name = node.title.trim().replace(/[\r\n]+/g, ' ')
      if (!name) {
        start ??= startNodeId(graph)
        name = node.id === start ? 'Start Node' : 'Untitled node'
      }
      if (name.toLowerCase().includes(query)) {
        nodes.push({ id, nodeId: node.id, name, context: canvas, instruction: node.instruction })
      }
    }
  }

  const options = [...canvases, ...nodes]
  // Keep the rows compact. Disambiguate duplicate names in the tooltip.
  const counts = new Map<string, number>()
  for (const { name, context } of options) {
    const key = name + '\n' + context
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const option of options) {
    if (counts.get(option.name + '\n' + option.context)! > 1) {
      const detail = option.instruction?.trim() || option.nodeId || option.id
      option.context = option.context ? option.context + '\n' + detail : detail
    }
  }
  return options
}

type Field = HTMLInputElement | HTMLTextAreaElement
type PickerProps = {
  source: MentionSource
  draft: Draft
  update: (draft: Draft) => void
  excludeNodeId?: string
  readOnly?: boolean
  submit?: () => void
}

export function useMentionPicker({ source, draft, update, excludeNodeId, readOnly, submit }: PickerProps) {
  const { activeId, tabs } = source.workspace
  const [caret, setCaret] = useState<number>()
  const [dismissed, setDismissed] = useState(false)
  const [composing, setComposing] = useState(false)
  const [highlight, setHighlight] = useState(0)
  const input = useRef<Field | null>(null)
  const pendingCaret = useRef<number>(undefined)
  const selected = useRef<HTMLButtonElement>(null)
  const listId = useId()
  const mention = readOnly || composing || dismissed || caret === undefined ? undefined : mentionQuery(draft, caret)
  const options = mention ? mentionOptions(source, mention.query.toLowerCase(), excludeNodeId) : []
  const index = Math.min(highlight, options.length - 1)
  const active = options[index]

  useLayoutEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest' })
  }, [active?.id, active?.nodeId])

  useLayoutEffect(() => {
    if (pendingCaret.current === undefined) return
    input.current?.setSelectionRange(pendingCaret.current, pendingCaret.current)
    pendingCaret.current = undefined
  }, [draft])

  function trackCaret(field: Field, edited = false) {
    input.current = field
    const next = field.selectionStart === field.selectionEnd ? field.selectionStart ?? undefined : undefined
    // React can report the same selection again after Escape or arrow keys.
    if (!edited && next === caret) return
    setCaret(next)
    setDismissed(false)
    setHighlight(0)
  }

  function pick({ id, nodeId, name }: Option) {
    if (!mention || caret === undefined) return
    const next = insertMention(draft, mention.start, caret, id, name, nodeId)
    pendingCaret.current = next.caret
    update(next.draft)
    setCaret(undefined)
  }

  function keyDown(event: KeyboardEvent<Field>) {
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
    } else if (key === 'Enter' && (active || submit)) {
      event.preventDefault()
      if (active) pick(active)
      else submit?.()
    }
  }

  const field = {
    value: draft.text,
    readOnly,
    'aria-autocomplete': 'list' as const,
    'aria-controls': active ? listId : undefined,
    'aria-activedescendant': active ? listId + '-' + index : undefined,
    onChange: ({ currentTarget: field }: SyntheticEvent<Field>) => {
      update(editDraft(draft, field.value, field.selectionStart ?? field.value.length))
      trackCaret(field, true)
    },
    onSelect: (event: SyntheticEvent<Field>) => trackCaret(event.currentTarget),
    onFocus: (event: SyntheticEvent<Field>) => trackCaret(event.currentTarget),
    onBlur: () => setCaret(undefined),
    onCompositionStart: () => setComposing(true),
    onCompositionEnd: () => setComposing(false),
    onKeyDown: keyDown,
  }

  const list = active && (
    <div id={listId} className="dropdown mention-options" role="listbox" aria-label="Canvases and nodes"
      onMouseDown={event => event.preventDefault()}>
      {options.map((option, i) => (
        <button key={JSON.stringify([option.id, option.nodeId])} type="button" role="option" id={listId + '-' + i}
          title={option.context ? option.name + '\n' + option.context : option.name}
          aria-description={option.nodeId ? 'Node in ' + option.context : 'Canvas ' + option.context}
          ref={i === index ? selected : undefined} aria-selected={i === index} tabIndex={-1}
          onMouseMove={() => setHighlight(i)} onClick={() => pick(option)}>
          {option.nodeId ? <PanelTop /> : <Workflow />}
          <span className="mention-name">{option.name}</span>
          {!option.nodeId && option.id === activeId && <span className="current">Current</span>}
          {!option.nodeId && tabs.includes(option.id) && <span className="in-tabs">In tabs</span>}
        </button>
      ))}
    </div>
  )
  return { field, list }
}
