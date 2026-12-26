import { useId, useRef, useState } from 'react'
import { Square } from 'lucide-react'
import type { CodexField } from './codex-request'
import type { PromptRequest } from './shared'

function selectedOptions(value?: string) {
  if (value) {
    try {
      const defaults = JSON.parse(value)
      if (Array.isArray(defaults)) return defaults.filter(option => typeof option === 'string')
    } catch { /* An invalid server default should leave the options unselected. */ }
  }
  return []
}

function Field({ field, name }: { field: CodexField; name: string }) {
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
  const attrs = { name, required, defaultValue: value ?? '' }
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

  async function reply(action?: string, submit = false) {
    if (sending || stopping) return
    const values = submit ? readFields(form.current!, fields) : {}
    if (submit && !form.current!.reportValidity()) return
    setSending(true)
    try {
      await window.graphit.answerPrompt(request.id, request.attemptId, action ? { action, values } : null)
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
      {fields.map((field, index) => <Field key={field.id} field={field} name={String(index)} />)}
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
