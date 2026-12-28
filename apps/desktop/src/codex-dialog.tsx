import { useId, useLayoutEffect, useRef, useState, type ChangeEventHandler } from 'react'
import { Pin, Square } from 'lucide-react'
import { MessageField } from './chat-composer'
import type { CodexField, CodexPrompt } from './codex-request'
import { PinOptions } from './pin-options'
import { canPinField, looksSensitive } from './project-pins'
import { QuestionOverview } from './question-overview'
import type { ChoicePin } from './shared'
import type { PendingPrompt, Workspace } from './workspace'

function selectedOptions(value?: string) {
  if (value) {
    try {
      const defaults = JSON.parse(value)
      if (Array.isArray(defaults)) return defaults.filter(option => typeof option === 'string')
    } catch { /* An invalid server default should leave the options unselected. */ }
  }
  return []
}

function Field({ field, name, value = field.value, onChange }: {
  field: CodexField
  name: string
  value?: string
  onChange?: ChangeEventHandler<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>
}) {
  const list = useId()
  const { label, type, options, required, minLength, maxLength } = field
  const choices = options?.map(option => (
    <option key={option.value} value={option.value}>
      {option.label}{option.description && ' — ' + option.description}
    </option>
  ))
  if (type === 'checkbox') return (
    <label className="check">
      <input type="checkbox" name={name} defaultChecked={value === 'true'} onChange={onChange} />{label}
    </label>
  )
  if (type === 'multiselect') return (
    <label>{label}
      <select multiple name={name} defaultValue={selectedOptions(value)} onChange={onChange}>{choices}</select>
    </label>
  )
  const attrs = { name, required, defaultValue: value ?? '', onChange }
  return (
    <label>{label}
      {type === 'json' ? <textarea {...attrs} spellCheck={false} />
        : type === 'select' && !field.allowOther ? (
          <select {...attrs}><option value="" />{choices}</select>
        ) : type === 'select' ? (
          <>
            <input {...attrs} list={list} />
            <datalist id={list}>{choices}</datalist>
          </>
        ) : (
          <input {...attrs} type={type} min={field.min} max={field.max} autoComplete={type === 'password' ? 'new-password' : undefined}
            step={field.integer ? 1 : 'any'} minLength={minLength} maxLength={maxLength} />
        )}
    </label>
  )
}

type PinProps = {
  field: CodexField
  index: number
  pin?: ChoicePin
  change: (pin?: ChoicePin) => void
  disabled: boolean
}

function canPinAnswer(field: CodexField, value: string) {
  const answer = value.trim()
  if (field.type === 'select' && !field.allowOther &&
      !field.options?.some(option => option.value === value && option.label === value)) return false
  return !!answer && !looksSensitive(answer) && !looksSensitive(field.label.trim() + '\n' + answer)
}

function AnswerPin({ field, index, pin, change, disabled, eligible }: PinProps & { eligible: boolean }) {
  return (
    <>
      <button type="button" aria-pressed={!!pin} aria-description={field.label} disabled={disabled || !eligible}
        onClick={() => change(pin ? undefined : { fieldIndex: index, kind: 'decision', scope: 'project' })}>
        <Pin /> Pin question and answer
      </button>
      {pin && <PinOptions kind={pin.kind} scope={pin.scope} chat={false}
        onChange={options => change({ fieldIndex: index, ...options })} />}
    </>
  )
}

type AnswerDraft = { text: string; choice?: number }
type View = 'card' | 'inspector' | 'chat'
type FormDraft = {
  answer?: AnswerDraft
  values: (string | undefined)[]
  pins: (ChoicePin | undefined)[]
  error?: string
  showError?: (error: string) => void
}

// The pending request owns the lifetime. Each surface edits its own answer.
const drafts = new WeakMap<object, Partial<Record<View, FormDraft>>>()

function useFormDraft({ draftKey, prompt }: PendingPrompt, view: View) {
  const [saved] = useState<FormDraft>(() => {
    const views = drafts.get(draftKey) ?? {}
    drafts.set(draftKey, views)
    const count = prompt.fields?.length ?? 0
    return views[view] ??= { values: Array(count), pins: Array(count) }
  })
  const [error, setError] = useState(saved.error)
  // A send may fail after its original inspector unmounted and a new one opened.
  useLayoutEffect(() => {
    saved.showError = setError
    return () => { delete saved.showError }
  }, [saved])
  function report(error: string) {
    saved.error = error
    saved.showError?.(error)
  }
  return { saved, error, report }
}

function fieldValue(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) {
  if (control instanceof HTMLSelectElement && control.multiple) {
    return JSON.stringify(Array.from(control.selectedOptions, option => option.value))
  }
  if (control instanceof HTMLInputElement && control.type === 'checkbox') return String(control.checked)
  return control.value
}

export function promptInput({ fields = [], actions }: CodexPrompt) {
  const userInput = actions.find(action => action.id === 'send')
  const question = userInput?.primary && fields.length === 1 &&
    (fields[0].type === 'text' || fields[0].type === 'select') ? fields[0] : undefined
  return { userInput, question }
}

function Question({ field, draft, change, disabled, answered }: {
  field: CodexField
  draft: AnswerDraft
  change: (draft: AnswerDraft) => void
  disabled: boolean
  answered: boolean
}) {
  const id = useId()
  const options = field.type === 'select' ? field.options : undefined
  return (
    <>
      <h3 className="answer-question" id={id}>{field.label}</h3>
      {!!options?.length && (
        <div className="answer-choices" role="group" aria-labelledby={id}>
          {options.map((option, index) => (
            <button key={index} type="button" className="answer-choice" disabled={disabled}
              aria-label={option.label} aria-description={option.description} aria-pressed={draft.choice === index}
              onClick={() => change({ text: '', choice: draft.choice === index ? undefined : index })}>
              <span className="answer-label">{option.label}</span>
              {option.description && <span className="answer-description">{option.description}</span>}
            </button>
          ))}
        </div>
      )}
      <MessageField action="Send answer" disabled={disabled || !answered}
        field={field.type === 'text' || field.allowOther ? {
          'aria-describedby': id, value: draft.text, readOnly: disabled,
          required: field.required && draft.choice === undefined, minLength: field.minLength, maxLength: field.maxLength,
          onChange: event => change({ text: event.target.value }),
        } : undefined} />
    </>
  )
}

function readFields(form: HTMLFormElement, fields: CodexField[]) {
  const data = new FormData(form)
  return Object.fromEntries(fields.map((field, index) => {
    const name = String(index)
    const control = form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    let value = String(data.get(name) ?? '')
    let error = ''
    if (field.type === 'json' && value) {
      try { JSON.parse(value) } catch { error = 'Enter valid JSON.' }
    }
    if (field.type === 'checkbox') value = String(data.has(name))
    if (field.type === 'multiselect' && (field.required || data.has(name))) {
      const selected = data.getAll(name)
      if (field.minItems !== undefined && selected.length < field.minItems) error = 'Choose at least ' + field.minItems + '.'
      if (field.maxItems !== undefined && selected.length > field.maxItems) error = 'Choose at most ' + field.maxItems + '.'
      value = JSON.stringify(selected)
    }
    control.setCustomValidity(error)
    return [field.id, value]
  }))
}

type PromptProps = {
  request: PendingPrompt
  view?: View
  answerPrompt: Workspace['answerPrompt']
  stop: () => void
  stopping: boolean
}

export function CodexPromptForm({ request, view = 'chat', answerPrompt, stop, stopping }: PromptProps) {
  const { title, detail, fields = [], actions } = request.prompt
  const titleId = useId()
  const form = useRef<HTMLFormElement>(null)
  const { sending } = request
  const { saved, error, report } = useFormDraft(request, view)
  const [pins, setPins] = useState(saved.pins)
  const [draft, setDraft] = useState<AnswerDraft>(saved.answer ?? { text: '' })
  const [fieldDrafts, setFieldDrafts] = useState(saved.values)
  const { userInput, question } = promptInput(request.prompt)
  const canPin = request.nodeId !== undefined
  const value = draft.choice === undefined ? draft.text.trim() : question?.options?.[draft.choice]?.value ?? ''
  const answered = !!value.trim()
  const disabled = stopping || !!sending

  function changePin(index: number, pin?: ChoicePin) {
    saved.pins = pins.with(index, pin)
    setPins(saved.pins)
  }

  function pinProps(field: CodexField, index: number): PinProps {
    return {
      field, index, pin: pins[index], disabled,
      change: pin => changePin(index, pin),
    }
  }

  async function reply(action?: string, submit = false) {
    if (disabled || (submit && question && !answered)) return
    const values = !submit ? {} : question ? { [question.id]: value } : readFields(form.current!, fields)
    if (submit && !form.current!.reportValidity()) return
    report('')
    try {
      const answer = action ? { action, values } : null
      const selected = pins.filter(pin => pin !== undefined)
      if (canPin && submit && action === 'send' && selected.length) {
        await answerPrompt(request, answer, selected)
      } else {
        await answerPrompt(request, answer)
      }
    } catch (e) {
      report(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <form ref={form} className={question ? 'codex-prompt answer-prompt' : 'codex-prompt'} autoComplete="off"
      aria-label={question ? title : undefined} aria-labelledby={question ? undefined : titleId}
      onSubmit={event => {
        event.preventDefault()
        if (question) void reply('send', true)
      }}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && !event.repeat) {
          event.preventDefault()
          void reply()
        }
      }}
    >
      {view === 'card' && <QuestionOverview prompt={request.prompt} form={form} />}
      {!question && <h3 id={titleId} tabIndex={view === 'card' ? -1 : undefined}>{title}</h3>}
      {detail && <div className="output">{detail}</div>}
      {question ? (
        <>
          <Question field={question} draft={draft} disabled={disabled} answered={answered} change={next => {
            saved.answer = canPinField(question) && !looksSensitive(next.text) ? next : undefined
            setDraft(next)
            if (pins[0]) changePin(0)
          }} />
          {canPin && canPinField(question) && <div className="pin-answer" inert={disabled}>
            <AnswerPin {...pinProps(question, 0)} eligible={canPinAnswer(question, value)} />
          </div>}
        </>
      ) : fields.map((field, index) => {
        const safe = canPinField(field)
        const input = <Field key={index} field={field} name={String(index)} value={fieldDrafts[index]}
          onChange={!safe ? undefined : ({ target }) => {
            const value = fieldValue(target)
            saved.values = fieldDrafts.with(index, looksSensitive(value) ? undefined : value)
            setFieldDrafts(saved.values)
            if (pins[index]) changePin(index)
          }} />
        if (!userInput || !safe || fields.some((other, i) => i !== index && other.id === field.id)) return input
        return <div className="pin-answer" key={index} inert={disabled}>
          {input}
          {canPin && <AnswerPin {...pinProps(field, index)} eligible={canPinAnswer(field, fieldDrafts[index] ?? '')} />}
        </div>
      })}
      {error && <div role="alert">{error}</div>}
      <footer>
        <button type="button" className="stop" disabled={disabled} onClick={stop}>
          <Square fill="currentColor" />{stopping ? 'Stopping' : 'Stop'}
        </button>
        {actions.map(action => !(question && action.id === 'send') && (
          <button key={action.id} type="button" className={action.primary ? 'run' : undefined} disabled={disabled}
            onClick={event => { if (event.detail <= 1) void reply(action.id, action.primary) }}
          >{action.label}</button>
        ))}
      </footer>
    </form>
  )
}
