import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { Pencil, Plus, Trash2, X } from 'lucide-react'
import type { Provider } from './shared'
import { message } from './workspace'

export function ProviderSettings({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [providers, setProviders] = useState<Provider[]>()
  const [editing, setEditing] = useState<Provider | 'new'>()
  const [clearKey, setClearKey] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const current = editing === 'new' ? undefined : editing

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    window.graphit.listProviders().then(setProviders).catch(e => setError(message(e)))
    return () => element.close()
  }, [])

  function edit(next?: Provider | 'new') {
    setError('')
    setClearKey(false)
    setEditing(next)
  }

  async function change(operation: Promise<Provider[]>) {
    setBusy(true)
    setError('')
    try {
      setProviders(await operation)
      edit()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const data = new FormData(event.currentTarget)
    const field = (name: string) => String(data.get(name) ?? '').trim()
    void change(window.graphit.saveProvider({
      id: current?.id, name: field('name'), baseUrl: field('baseUrl'), model: field('model'),
      apiKey: clearKey ? '' : field('apiKey') || undefined,
    }))
  }

  return (
    <dialog ref={dialog} className="codex-dialog provider-settings" aria-labelledby="settings-title"
      onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); if (!busy) close() }}>
      <div className="settings-heading">
        <h2 id="settings-title">Settings</h2>
        <button title="Close settings" aria-label="Close settings" disabled={busy} onClick={close}><X /></button>
      </div>
      {editing ? <>
        <form id="provider-form" autoComplete="off" onSubmit={save}>
          <h3>{current ? 'Edit provider' : 'Add provider'}</h3>
          <label>Name<input name="name" defaultValue={current?.name} required autoFocus /></label>
          <label>Base URL<input name="baseUrl" type="url" defaultValue={current?.baseUrl} required spellCheck={false} /></label>
          <label>Model ID<input name="model" defaultValue={current?.model} required spellCheck={false} /></label>
          <label>API key<input name="apiKey" type="password" autoComplete="new-password" disabled={clearKey}
            placeholder={current?.hasApiKey && !clearKey ? '••••••••' : 'Optional'} /></label>
          {current?.hasApiKey && <label className="check">
            <input type="checkbox" checked={clearKey} onChange={event => setClearKey(event.target.checked)} />
            Clear saved API key
          </label>}
          {error && <div role="alert">{error}</div>}
        </form>
        <footer>
          {current && <button className="stop" disabled={busy} onClick={() => {
            if (window.confirm('Delete provider “' + current.name + '”?')) {
              void change(window.graphit.deleteProvider(current.id))
            }
          }}><Trash2 />Delete provider</button>}
          <button disabled={busy} onClick={() => edit()}>Cancel</button>
          <button className="run" form="provider-form" disabled={busy}>Save</button>
        </footer>
      </> : <section>
        <h3>OpenAI-compatible providers</h3>
        {error && <div role="alert">{error}</div>}
        {providers?.map(provider => (
          <button key={provider.id} aria-label={'Edit ' + provider.name} onClick={() => edit(provider)}>
            <span>{provider.name}</span><Pencil />
          </button>
        ))}
        <button className="provider-add" disabled={!providers} onClick={() => edit('new')}><Plus />Add provider</button>
      </section>}
    </dialog>
  )
}
