import { useId, useRef, useState, type ChangeEventHandler } from 'react'
import { Pin, Square } from 'lucide-react'
import { MessageField } from './chat-composer'
import type { CodexField, CodexPrompt } from './codex-request'
import { PinOptions } from './pin-options'
import { canPinField, looksSensitive } from './project-pins'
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

function Field({ field, name, onChange }: {
  field: CodexField
  name: string
  onChange?: ChangeEventHandler<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>
}) {
  const list = useId()
  const { label, value, type, options, required, minLength, maxLength } = field
  const choices = options?.map(option => (
    <option key={option.value} value={option.value}>
      {option.label}{option.description && ' — ' + option.description}
    </option>
  ))
  if (type === 'checkbox') return (
    <label className="check">
      <input type="checkbox" name={name} defaultChecked={value === 'true'} />{label}
    </label>
  )
  if (type === 'multiselect') return (
    <label>{label}
      <select multiple name={name} defaultValue={selectedOptions(value)}>{choices}</select>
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
  chat: boolean
  disabled: boolean
}

function canPinAnswer(field: CodexField, value: string) {
  const answer = value.trim()
  return !!answer && !looksSensitive(answer) && !looksSensitive(field.label.trim() + '\n' + answer)
}

function AnswerPin({ field, index, pin, change, chat, disabled, eligible }: PinProps & { eligible: boolean }) {
  return (
    <>
      <button type="button" aria-pressed={!!pin} aria-description={field.label} disabled={disabled || !eligible}
        onClick={() => change(pin ? undefined : { fieldIndex: index, kind: 'decision', scope: 'project' })}>
        <Pin /> Pin question and answer
      </button>
      {pin && <PinOptions kind={pin.kind} scope={pin.scope} chat={chat}
        onChange={options => change({ fieldIndex: index, ...options })} />}
    </>
  )
}

function ChoiceField(props: PinProps) {
  const [eligible, setEligible] = useState(false)
  return (
    <div className="pin-answer">
      <Field field={props.field} name={String(props.index)} onChange={event => {
        setEligible(canPinAnswer(props.field, event.target.value))
        if (props.pin) props.change()
      }} />
      <AnswerPin {...props} eligible={eligible} />
    </div>
  )
}

type AnswerDraft = { text: string; choice?: number }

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
  answerPrompt: Workspace['answerPrompt']
  stop: () => void
  stopping: boolean
}

export function CodexPromptForm({ request, answerPrompt, stop, stopping }: PromptProps) {
  const { title, detail, fields = [], actions } = request.prompt
  const titleId = useId()
  const form = useRef<HTMLFormElement>(null)
  const { sending } = request
  const [error, setError] = useState('')
  const [pins, setPins] = useState<(ChoicePin | undefined)[]>(() => Array(fields.length))
  const [draft, setDraft] = useState<AnswerDraft>({ text: '' })
  const { userInput, question } = promptInput(request.prompt)
  const value = draft.choice === undefined ? draft.text.trim() : question?.options?.[draft.choice]?.value ?? ''
  const answered = !!value.trim()
  // PromptRegistry only pins restricted choices whose submitted value is a visible label.
  const canPinChoice = question?.type !== 'select' || question.allowOther ||
    !!question.options?.some(option => option.value === value && option.label === value)
  const disabled = stopping || !!sending

  function pinProps(field: CodexField, index: number): PinProps {
    return {
      field, index, pin: pins[index], chat: request.chatId !== undefined, disabled,
      change: pin => setPins(current => current.with(index, pin)),
    }
  }

  async function reply(action?: string, submit = false) {
    if (disabled || (submit && question && !answered)) return
    const values = !submit ? {} : question ? { [question.id]: value } : readFields(form.current!, fields)
    if (submit && !form.current!.reportValidity()) return
    setError('')
    try {
      const answer = action ? { action, values } : null
      const selected = pins.filter(pin => pin !== undefined)
      if (submit && action === 'send' && selected.length) {
        await answerPrompt(request, answer, selected)
      } else {
        await answerPrompt(request, answer)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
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
      {!question && <h3 id={titleId}>{title}</h3>}
      {detail && <div className="output">{detail}</div>}
      {question ? (
        <>
          <Question field={question} draft={draft} disabled={disabled} answered={answered} change={next => {
            setDraft(next)
            if (pins[0]) setPins([undefined])
          }} />
          {canPinField(question) && <div className="pin-answer" inert={disabled}>
            <AnswerPin {...pinProps(question, 0)} eligible={canPinChoice && canPinAnswer(question, value)} />
          </div>}
        </>
      ) : fields.map((field, index) => {
        if (!userInput || !canPinField(field) || fields.some((other, i) => i !== index && other.id === field.id)) {
          return <Field key={index} field={field} name={String(index)} />
        }
        return <ChoiceField key={index} {...pinProps(field, index)} />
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
