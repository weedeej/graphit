import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { Pencil, Plug, Plus, SquareTerminal, Trash2, X } from 'lucide-react'
import { forgetProvider } from './model-preferences'
import type { CodexStatus, Provider } from './shared'
import { message } from './workspace'
import './provider-settings.css'

function CliStatus({ status }: { status?: CodexStatus | null }) {
  const label = status === undefined ? 'Checking…' : !status ? 'Unavailable' : !status.installed ? 'Not installed'
    : status.signedIn === undefined ? 'Installed' : status.signedIn ? 'Signed in' : 'Signed out'
  return (
    <div className="cli-status" role="status" aria-label="Codex CLI">
      <SquareTerminal />Codex CLI
      {status?.version && <span>{status.version}</span>}
      <strong className={status?.signedIn ? 'signed-in' : undefined}>{label}</strong>
    </div>
  )
}

type Header = { id: string; savedName?: string }

export function ProviderSettings({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [status, setStatus] = useState<CodexStatus | null>()
  const [providers, setProviders] = useState<Provider[]>()
  const [editing, setEditing] = useState<Provider | 'new'>()
  const [headers, setHeaders] = useState<Header[]>([])
  const [clearKey, setClearKey] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const current = editing === 'new' ? undefined : editing

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    window.graphit.codexStatus().then(setStatus).catch(() => setStatus(null))
    window.graphit.listProviders().then(setProviders).catch(e => setError(message(e)))
    return () => element.close()
  }, [])

  useLayoutEffect(() => {
    if (error) dialog.current?.querySelector('[role=alert]')?.scrollIntoView({ block: 'nearest' })
  }, [error])

  function edit(next?: Provider | 'new') {
    setError('')
    setClearKey(false)
    setHeaders(next && next !== 'new' ? next.headerNames.map(savedName => ({ id: savedName, savedName })) : [])
    setEditing(next)
  }

  async function change(operation: Promise<Provider[]>, removed?: string) {
    setBusy(true)
    setError('')
    try {
      setProviders(await operation)
      if (removed) forgetProvider(removed)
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
      id: current?.id, name: field('name'), baseUrl: field('baseUrl'),
      apiKey: clearKey ? '' : field('apiKey') || undefined,
      headers: headers.map(({ id }) => ({ name: field('name-' + id), value: field('value-' + id) || undefined })),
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
      <div className="settings-layout">
        <nav aria-label="Settings categories">
          <button aria-current="page" aria-controls="providers" disabled={busy} onClick={() => edit()}>
            <Plug />Providers
          </button>
        </nav>
        <section id="providers" aria-labelledby="providers-title">
          {editing ? <>
            <form id="provider-form" autoComplete="off" onSubmit={save}>
              <h3 id="providers-title">{current ? 'Edit provider' : 'Add provider'}</h3>
              <label>Name<input name="name" defaultValue={current?.name} required autoFocus /></label>
              <label>Base URL<input name="baseUrl" type="url" defaultValue={current?.baseUrl} required spellCheck={false} /></label>
              <label>API key<input name="apiKey" type="password" autoComplete="new-password" disabled={clearKey}
                placeholder={current?.hasApiKey && !clearKey ? '••••••••' : 'Bearer token (optional)'} /></label>
              {current?.hasApiKey && <label className="check">
                <input type="checkbox" checked={clearKey} onChange={event => setClearKey(event.target.checked)} />
                Clear saved API key
              </label>}
              <div className="headers-title">
                <h4>Custom headers</h4>
                <button type="button" onClick={() => setHeaders([...headers, { id: crypto.randomUUID() }])}>
                  <Plus />Add header
                </button>
              </div>
              {headers.map(({ id, savedName }) => (
                <div className="header-fields" key={id}>
                  <input name={'name-' + id} aria-label="Header name" placeholder="Header name" spellCheck={false}
                    defaultValue={savedName} required autoFocus={!savedName} />
                  <input name={'value-' + id} aria-label="Header value" type="password" autoComplete="new-password"
                    placeholder={savedName ? '••••••••' : 'Header value'} required={!savedName} />
                  <button type="button" title="Remove header" aria-label="Remove header"
                    onClick={() => setHeaders(headers.filter(header => header.id !== id))}><X /></button>
                </div>
              ))}
              {error && <div role="alert">{error}</div>}
            </form>
            <footer>
              {current && <button className="stop" disabled={busy} onClick={() => {
                if (window.confirm('Delete provider “' + current.name + '”?')) {
                  void change(window.graphit.deleteProvider(current.id), current.id)
                }
              }}><Trash2 />Delete provider</button>}
              <button disabled={busy} onClick={() => edit()}>Cancel</button>
              <button className="run" form="provider-form" disabled={busy}>Save</button>
            </footer>
          </> : <div className="providers-list">
            <h3 id="providers-title">Providers</h3>
            <CliStatus status={status} />
            <h4>OpenAI-compatible providers</h4>
            {error && <div role="alert">{error}</div>}
            {providers?.map(provider => (
              <button key={provider.id} aria-label={'Edit ' + provider.name} onClick={() => edit(provider)}>
                <span>{provider.name}</span><Pencil />
              </button>
            ))}
            <button className="provider-add" disabled={!providers} onClick={() => edit('new')}><Plus />Add provider</button>
          </div>}
        </section>
      </div>
    </dialog>
  )
}
