import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BookOpen, CircleAlert, Crosshair, FileSearch, FileText, Highlighter, MessageSquarePlus, Monitor, Pencil, Reply, TextSelect, Trash2, X } from 'lucide-react'
import { AgentReply } from './agent-reply'
import { previewChoices } from './preview-choices'
import type { PassageNote, ResultEvidence, ResultNote } from './result-evidence'
import { ResultPreview, type PreviewChoice } from './result-preview'
import type { ResultSource } from './result-source'
import { ResultThumbnail } from './result-thumbnail'
import { selectionSensitivity, useSelectionSteering } from './selection-steering'
import { message } from './workspace'
import './result-actions.css'

type ResultProps = { projectId: string; source: string; text: string; draftKey?: object }
type OutputProps = ResultProps & {
  extraAction?: (result: ResultProps & { passage: () => string; disabled: boolean }) => ReactNode
  failed?: boolean
  showThumbnail?: boolean
  onThumbnailReady?: () => void
  plain?: boolean
  notes?: ResultNote[]
  saveNotes: (notes: ResultNote[]) => Promise<void>
  className?: string
}
type Passage = Omit<PassageNote, 'note'>

function containedSelection(output: HTMLElement) {
  const selection = window.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  if (output.contains(range.commonAncestorContainer)) return { range, selection }
}

function rangeElement(range: Range) {
  const container = range.commonAncestorContainer
  return container instanceof Element ? container : container.parentElement
}

function selectedPassage(output: HTMLElement, plain: boolean): Passage | undefined {
  const selected = containedSelection(output)
  if (!selected) return
  const { range, selection } = selected
  // DOM offsets distinguish repeated phrases, even across Markdown elements.
  const before = document.createRange()
  before.selectNodeContents(output)
  before.setEnd(range.startContainer, range.startOffset)
  const start = before.toString().length
  const quote = plain ? range.toString() : selection.toString()
  if (!quote.trim()) return
  return plain ? { start, plain, quote } : { start, end: start + range.toString().length, plain, quote }
}

function selectText(output: HTMLElement, passage?: Passage) {
  const range = document.createRange()
  range.selectNodeContents(output)
  if (passage) {
    const { start, end = start + passage.quote.length } = passage
    const nodes = document.createTreeWalker(output, NodeFilter.SHOW_TEXT)
    let offset = 0
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      const next = offset + node.textContent!.length
      if (offset <= start && start < next) range.setStart(node, start - offset)
      if (end <= next) {
        range.setEnd(node, end - offset)
        break
      }
      offset = next
    }
    range.startContainer.parentElement?.scrollIntoView({ block: 'nearest' })
  }
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
}

function Action({ label, onClick, disabled, children }: {
  label: string; onClick: () => void; disabled?: boolean; children: ReactNode
}) {
  return <button type="button" title={label} aria-label={label} disabled={disabled} onClick={onClick}>{children}</button>
}

export function EvidenceQuote({ evidence }: { evidence: ResultEvidence }) {
  return (
    <figure className="result-evidence">
      <figcaption>{evidence.failed && <CircleAlert aria-label="Failed" />}{evidence.source}</figcaption>
      <blockquote>{evidence.quote}</blockquote>
      {evidence.note && <div>{evidence.note}</div>}
    </figure>
  )
}

type Draft = { evidence: ResultEvidence; value: string } | { passage: Passage; value: string; index?: number }
// Retain drafts when switching inspectors without persisting them to the graph.
const drafts = new WeakMap<object, Draft>()

function useResultEditor({ projectId, draftKey }: ResultProps, notes: ResultNote[] = [], saveNotes?: OutputProps['saveNotes']) {
  const [draft, setDraft] = useState(() => draftKey && drafts.get(draftKey))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  function change(next?: Draft) {
    if (draftKey) {
      if (next) drafts.set(draftKey, next)
      else drafts.delete(draftKey)
    }
    setDraft(next)
    setError('')
  }
  async function save(action: () => Promise<void>) {
    if (saving) return
    setSaving(true)
    try {
      await action()
      change()
    } catch (e) {
      setError(message(e))
    } finally {
      setSaving(false)
    }
  }
  function submit() {
    if (!draft?.value.trim()) return
    if ('evidence' in draft) return save(() => window.graphit.proposeFollowUp(projectId, draft.value, draft.evidence))
    const note = { ...draft.passage, note: draft.value }
    return save(() => saveNotes!(draft.index === undefined ? [...notes, note] : notes.with(draft.index, note)))
  }
  const editor = draft && (
    <div className="result-editor" onKeyDown={event => {
      event.stopPropagation()
      if (event.key === 'Escape' && !event.nativeEvent.isComposing && !saving) change()
    }}>
      {'evidence' in draft ? <EvidenceQuote evidence={draft.evidence} /> : <blockquote>{draft.passage.quote}</blockquote>}
      <textarea autoFocus aria-label={'evidence' in draft ? 'Follow-up instructions' : 'Annotation'}
        placeholder={'evidence' in draft ? 'What should Codex do?' : 'Add a note'}
        disabled={saving} value={draft.value} onChange={event => change({ ...draft, value: event.target.value })} />
      <div className="result-tools">
        <button type="button" disabled={saving} onClick={() => change()}>Cancel</button>
        <button type="button" className="run" disabled={saving || !draft.value.trim()} onClick={submit}>
          {'evidence' in draft ? 'Propose follow-up' : 'Save annotation'}
        </button>
      </div>
    </div>
  )
  return {
    editor: <>{editor}{error && <div className="composer-error" role="alert">{error}</div>}</>,
    editing: !!draft || saving, change, save,
  }
}

export function FailedCheckAction(props: ResultProps) {
  const { text, source } = props
  const { change, editor, editing } = useResultEditor(props)
  return (
    <div className="result-check">
      {!editing && <div className="result-tools">
        <Action label="Follow up on failed check" onClick={() => change({
          evidence: { source, quote: text, failed: true }, value: '',
        })}><Reply /> Follow up</Action>
      </div>}
      {editor}
    </div>
  )
}

function sourceTargets(text: string, selected?: Passage) {
  let input = (selected?.quote ?? text).trim()
  const targets = new Set<string>()
  if (selected && !selected.plain) {
    const range = window.getSelection()!.getRangeAt(0)
    const reference = rangeElement(range)?.closest<HTMLElement>('.reply-reference')?.dataset.source
    if (reference) return [reference]
    // A selection may span several links and surrounding text. Scan only the
    // destinations, never a filename or URL used as a display label.
    const fragment = range.cloneContents()
    const links = fragment.querySelectorAll<HTMLElement>('.reply-reference[data-source]')
    for (const link of links) {
      targets.add(link.dataset.source!)
      link.replaceWith(' ')
    }
    if (links.length) input = fragment.textContent!.trim()
  }
  // A selected local path may itself contain spaces, even without quotes.
  const file = /(?:\.[\p{L}][\w-]*|[\\/][\w.-]+)(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?$/iu
  if (!targets.size && file.test(input) && /^(?:[a-z]:)?[^\s"'()\x60]*[\\/][^<>\n"'()\x60]*$/i.test(input) &&
      !/\.\w+(?::\d+)?\s/.test(input) && !input.includes('://')) return [input]
  // Consume each Markdown link in one token so its label is skipped in plain text too.
  const tokens = /\[[^[\]\n]*\]\(\s*(?:<([^>\n]+)>|((?:[^\s()]|\([^\s()]*\))+))|\x60([^\x60\n]+)\x60|"([^"\n]+)"|'([^'\n]+)'|https?:\/\/[^\s<>"'\x60]+|[^\s\x60[\]()<>,"']+/gi
  for (const [token, path, destination, code, double, single] of input.matchAll(tokens)) {
    const target = path ?? destination ?? code ?? double ?? single ?? token.replace(/[.;:!?*)]+$/, '')
    if (path || destination || /^https?:\/\//i.test(target) || file.test(target)) targets.add(target)
  }
  if (selected && !targets.size && !input.includes('\n')) return [input]
  return [...targets]
}

function SourcePreview({ projectId, file, close }: { projectId: string; file: ResultSource; close: () => void }) {
  const { path, text, line } = file
  const review = useSelectionSteering(projectId)
  const preview = useRef<HTMLDivElement>(null)
  const code = useRef<HTMLPreElement>(null)
  const [selected, setSelected] = useState(false)
  useLayoutEffect(() => {
    const panel = preview.current!
    panel.scrollIntoView({ block: 'nearest' })
    panel.querySelector('mark')?.scrollIntoView({ block: 'center', container: 'nearest' } as ScrollIntoViewOptions)
    function update() {
      setSelected(!!containedSelection(code.current!)?.range.toString().trim())
    }
    update()
    document.addEventListener('selectionchange', update)
    return () => document.removeEventListener('selectionchange', update)
  }, [file])
  function attach() {
    const passage = selectedPassage(code.current!, true)
    if (!passage) return
    const { start, quote } = passage
    // Use the selected occurrence, even when the same text appears on the linked line.
    const first = text.slice(0, start).split('\n').length
    const last = first + quote.replace(/\n$/, '').split('\n').length - 1
    const source = first === last ? `${path}:${first}` : `${path}#L${first}-L${last}`
    review({ kind: 'code', source, quote, ...selectionSensitivity(text, quote) })
  }
  let content: ReactNode = text
  if (line) {
    let start = 0
    for (let n = 1; n < line; n++) {
      start = text.indexOf('\n', start) + 1
      if (!start) break
    }
    if (start || line === 1) {
      const end = text.indexOf('\n', start)
      const after = end < 0 ? text.length : end
      content = <>{text.slice(0, start)}<mark>{text.slice(start, after)}</mark>{text.slice(after)}</>
    }
  }
  return (
    <div className="result-source" ref={preview}>
      <div className="result-tools">
        <strong>{path}{line && ':' + line}</strong>
        <button type="button" title="Attach selected code" aria-label="Attach selected code" aria-haspopup="dialog"
          disabled={!selected} onMouseDown={event => event.preventDefault()} onClick={attach}><Crosshair />Attach</button>
        <Action label="Close source" onClick={close}><X /></Action>
      </div>
      <pre ref={code} tabIndex={0}>{content}</pre>
    </div>
  )
}

export function ResultOutput(props: OutputProps) {
  // Parents key by attempt or chat turn. A changed reply must also drop any
  // selection or open preview, even when it still names the same file.
  return <ResultBody key={props.projectId + '\n' + props.text} {...props} />
}

function ResultBody(props: OutputProps) {
  const { projectId, source, text, failed, className, notes = [], saveNotes } = props
  const [plain, setPlain] = useState(!!(failed || props.plain))
  const [preview, setPreview] = useState<ResultSource | null>(null)
  const previews = useMemo(() => previewChoices(text), [text])
  const [choice, setChoice] = useState<PreviewChoice>()
  const [targets, setTargets] = useState<(string | PreviewChoice)[]>([])
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState('')
  const output = useRef<HTMLDivElement>(null)
  const { editor, editing, change, save } = useResultEditor(props, notes, saveNotes)
  const review = useSelectionSteering(projectId)
  const toggle = plain ? 'Formatted text' : 'Plain text'

  function passage() {
    return selectedPassage(output.current!, plain) ?? { quote: text, start: 0, plain: true }
  }
  function steer() {
    const selected = containedSelection(output.current!)
    const code = selected && !plain && rangeElement(selected.range)?.closest('code, pre')
    const quote = selected ? (plain || code ? selected.range : selected.selection).toString() : text
    if (!quote.trim() || (!selected && window.getSelection()?.isCollapsed === false)) {
      setError('Select text within this result.')
      return
    }
    setError('')
    review({ kind: code ? 'code' : 'result', source, quote, ...selectionSensitivity(text, quote) })
  }
  function show(note: PassageNote) {
    setPlain(note.plain)
    requestAnimationFrame(() => { if (output.current) selectText(output.current, note) })
  }
  function followUp({ quote, note }: { quote: string; note?: string }) {
    change({ evidence: { source, quote, ...(note && { note }), ...(failed && { failed }) }, value: '' })
  }
  async function open(target: string | PreviewChoice) {
    setError('')
    if (typeof target !== 'string') {
      setChoice(target)
      setTargets([])
      return
    }
    setOpening(true)
    try {
      setPreview(await window.graphit.openResultSource(projectId, target))
      setTargets([])
    } catch (e) {
      setError(message(e))
    } finally {
      setOpening(false)
    }
  }
  function chooseSource() {
    setPreview(null)
    setTargets([])
    setError('')
    const selected = selectedPassage(output.current!, plain)
    const whole = selected?.start === 0 && (selected.end ?? selected.quote.length) === output.current!.textContent.length
    const choices = sourceTargets(text, whole ? undefined : selected)
    if (!choices.length) setError('Select a file path or URL in the output.')
    // Always show the destination before opening a browser, even for a single link.
    if (choices.length === 1 && !/^https?:\/\//i.test(choices[0])) return open(choices[0])
    setTargets(choices)
  }
  function choosePreview() {
    if (previews.length === 1) return open(previews[0])
    setError('')
    setTargets(previews)
  }

  const reply = (
    <div className={className ? 'output ' + className : 'output'} ref={output} role={failed ? 'alert' : undefined}>
      {plain ? text : <AgentReply text={text} />}
    </div>
  )
  return (
    <div className="result-output" role="group" aria-label="Result">
      {props.showThumbnail && previews.length > 0 ? (
        <div className="result-with-thumbnail">
          {reply}
          <ResultThumbnail projectId={projectId} choices={previews} onReady={props.onThumbnailReady} />
        </div>
      ) : reply}
      <div className="result-tools" onMouseDown={event => event.preventDefault()}>
        <Action label="Select output" onClick={() => selectText(output.current!)}><TextSelect /></Action>
        <Action label={toggle} onClick={() => setPlain(!plain)}>{plain ? <BookOpen /> : <FileText />}</Action>
        <Action label="Annotate passage" disabled={editing}
          onClick={() => change({ passage: passage(), value: '' })}><MessageSquarePlus /></Action>
        <Action label="Open source" disabled={opening} onClick={chooseSource}><FileSearch /></Action>
        {previews.length > 0 && <Action label="Preview UI" disabled={opening || editing} onClick={choosePreview}>
          <Monitor />
        </Action>}
        {props.extraAction?.({ projectId, source, text, passage: () => passage().quote, disabled: editing })}
        <button type="button" title="Steer result" aria-label="Steer result" aria-haspopup="dialog"
          disabled={editing} onClick={steer}><Crosshair /></button>
        <Action label="Follow up" disabled={editing} onClick={() => followUp(passage())}><Reply /> Follow up</Action>
      </div>
      {targets.length > 0 && <div className="result-targets">
        {targets.map(target => {
          const label = typeof target === 'string' ? target : target.source
          return <button key={label} type="button" dir="ltr" onClick={() => open(target)}
            disabled={opening || (editing && typeof target !== 'string')}>{label}</button>
        })}
        <button type="button" disabled={opening} onClick={() => { setTargets([]); setError('') }}>Cancel</button>
      </div>}
      {error && <div className="composer-error" role="alert">{error}</div>}
      {preview && <SourcePreview projectId={projectId} file={preview} close={() => setPreview(null)} />}
      {choice && <ResultPreview projectId={projectId} resultSource={source} choice={choice} notes={notes} saveNotes={saveNotes}
        close={() => setChoice(undefined)} />}
      {editor}
      {notes.map((note, index) => 'quote' in note && (
        <div className="result-note" key={index}>
          <blockquote>{note.quote}</blockquote>
          <div>{note.note}</div>
          <div className="result-tools">
            <Action label="Show passage" onClick={() => show(note)}><Highlighter /></Action>
            <Action label="Edit annotation" disabled={editing}
              onClick={() => change({ passage: note, index, value: note.note })}><Pencil /></Action>
            <Action label="Delete annotation" disabled={editing}
              onClick={() => save(() => saveNotes(notes.toSpliced(index, 1)))}><Trash2 /></Action>
            <Action label="Follow up on annotation" disabled={editing} onClick={() => followUp(note)}><Reply /> Follow up</Action>
          </div>
        </div>
      ))}
    </div>
  )
}
