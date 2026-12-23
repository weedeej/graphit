import { useId, useLayoutEffect, useRef, useState } from 'react'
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
          <input {...attrs} type={type} min={field.min} max={field.max}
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

type DialogProps = { request: PromptRequest; stop: () => void; stopping: boolean }

export function CodexDialog({ request, stop, stopping }: DialogProps) {
  const { title, detail, fields = [], actions } = request.prompt
  const dialog = useRef<HTMLDialogElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    element.querySelector('h2')?.focus()
    return () => element.close()
  }, [])

  async function reply(action?: string, submit = false) {
    if (sending || stopping) return
    const values = submit ? readFields(form.current!, fields) : {}
    if (submit && !form.current!.reportValidity()) return
    setSending(true)
    try {
      await window.graphit.answerPrompt(request.id, action ? { action, values } : null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setSending(false)
    }
  }

  return (
    <dialog ref={dialog} className="codex-dialog" aria-labelledby="codex-title"
      onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); void reply() }}
    >
      <h2 id="codex-title" tabIndex={-1}>{title}</h2>
      <form ref={form} autoComplete="off" onSubmit={event => event.preventDefault()}>
        {detail && <div className="output">{detail}</div>}
        {fields.map((field, index) => <Field key={field.id} field={field} name={String(index)} />)}
        {error && <div role="alert">{error}</div>}
      </form>
      <footer>
        <button className="stop" disabled={stopping} onClick={stop}>
          <Square fill="currentColor" />{stopping ? 'Stopping' : 'Stop'}
        </button>
        {actions.map(action => (
          <button key={action.id} className={action.primary ? 'run' : undefined} disabled={sending || stopping}
            onClick={() => reply(action.id, action.primary)}
          >{action.label}</button>
        ))}
      </footer>
    </dialog>
  )
}
