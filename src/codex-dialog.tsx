import { useId, useRef, useState, type ChangeEventHandler } from 'react'
import { Pin, Square } from 'lucide-react'
import type { CodexField } from './codex-request'
import { PinOptions } from './pin-options'
import { canPinField, looksSensitive } from './project-pins'
import type { ChoicePin, PromptRequest } from './shared'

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

function ChoiceField({ field, index, pin, change, chat, disabled }: {
  field: CodexField
  index: number
  pin?: ChoicePin
  change: (pin?: ChoicePin) => void
  chat: boolean
  disabled: boolean
}) {
  const [eligible, setEligible] = useState(false)
  return (
    <div className="pin-answer">
      <Field field={field} name={String(index)} onChange={event => {
        const answer = event.target.value.trim()
        setEligible(!!answer && !looksSensitive(answer) && !looksSensitive(field.label.trim() + '\n' + answer))
        if (pin) change()
      }} />
      <button type="button" aria-pressed={!!pin} aria-description={field.label} disabled={disabled || !eligible}
        onClick={() => change(pin ? undefined : { fieldIndex: index, kind: 'decision', scope: 'project' })}>
        <Pin /> Pin question and answer
      </button>
      {pin && <PinOptions kind={pin.kind} scope={pin.scope} chat={chat}
        onChange={options => change({ fieldIndex: index, ...options })} />}
    </div>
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

type PromptProps = { request: PromptRequest; stop: () => void; stopping: boolean }

export function CodexPromptForm({ request, stop, stopping }: PromptProps) {
  const { title, detail, fields = [], actions } = request.prompt
  const titleId = useId()
  const form = useRef<HTMLFormElement>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [pins, setPins] = useState<(ChoicePin | undefined)[]>(() => Array(fields.length))
  const userInput = actions.some(action => action.id === 'send')

  async function reply(action?: string, submit = false) {
    if (sending || stopping) return
    const values = submit ? readFields(form.current!, fields) : {}
    if (submit && !form.current!.reportValidity()) return
    setSending(true)
    try {
      const answer = action ? { action, values } : null
      const selected = pins.filter(pin => pin !== undefined)
      if (submit && action === 'send' && selected.length) {
        await window.graphit.answerPrompt(request.id, request.attemptId, answer, selected)
      } else {
        await window.graphit.answerPrompt(request.id, request.attemptId, answer)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setSending(false)
    }
  }

  return (
    <form ref={form} className="codex-prompt" aria-labelledby={titleId} autoComplete="off"
      onSubmit={event => event.preventDefault()}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && !event.repeat) {
          event.preventDefault()
          void reply()
        }
      }}
    >
      <h3 id={titleId}>{title}</h3>
      {detail && <div className="output">{detail}</div>}
      {fields.map((field, index) => {
        if (!userInput || !canPinField(field) || fields.some((other, i) => i !== index && other.id === field.id)) {
          return <Field key={index} field={field} name={String(index)} />
        }
        return <ChoiceField key={index} field={field} index={index} pin={pins[index]} chat={request.chatId !== undefined}
          change={pin => setPins(current => current.with(index, pin))} disabled={sending || stopping} />
      })}
      {error && <div role="alert">{error}</div>}
      <footer>
        <button type="button" className="stop" disabled={stopping || sending} onClick={stop}>
          <Square fill="currentColor" />{stopping ? 'Stopping' : 'Stop'}
        </button>
        {actions.map(action => (
          <button key={action.id} type="button" className={action.primary ? 'run' : undefined} disabled={sending || stopping}
            onClick={event => { if (event.detail <= 1) void reply(action.id, action.primary) }}
          >{action.label}</button>
        ))}
      </footer>
    </form>
  )
}
