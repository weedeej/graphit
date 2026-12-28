import { startTransition, useActionState, useLayoutEffect, useOptimistic, useRef, useState, type FormEvent } from 'react'
import { Boxes, Pencil, Plug, Plus, Server, SquareTerminal, Trash2, Workflow, X } from 'lucide-react'
import { McpSettings } from './mcp-settings'
import { forgetProvider } from './model-preferences'
import { ModelSettingsPicker } from './model-settings'
import type { CodexStatus, ModelSettings, Project, Provider } from './shared'
import { message, type Workspace } from './workspace'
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
type SettingsProps = Pick<Workspace, 'projects' | 'autoCompleteDays' | 'setAutoCompleteDays' | 'setModelPreference' |
  'forgetProviderPreferences'> & { project?: Project; close: () => void }
const defaults = [
  { scope: 'quickChat', heading: 'Quick Chat' },
  { scope: 'agentNode', heading: 'Agent-Created Nodes' },
] as const
type ModelEdit = { projectId: string; scope: typeof defaults[number]['scope']; settings?: ModelSettings }
type ModelErrors = Partial<Record<ModelEdit['scope'], string>>

function showModelError(alert: HTMLDivElement | null) {
  alert?.scrollIntoView({ block: 'nearest' })
}

export function ProviderSettings({ close, project, projects, autoCompleteDays, setAutoCompleteDays,
  setModelPreference, forgetProviderPreferences }: SettingsProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [category, setCategory] = useState<'providers' | 'canvases' | 'models' | 'mcp'>('providers')
  const [status, setStatus] = useState<CodexStatus | null>()
  const [providers, setProviders] = useState<Provider[]>()
  const [editing, setEditing] = useState<Provider | 'new'>()
  const [headers, setHeaders] = useState<Header[]>([])
  const [clearKey, setClearKey] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [canvasError, setCanvasError] = useState('')
  const current = editing === 'new' ? undefined : editing

  // Queue writes in selection order without disabling the focused picker. Failed edits
  // fall back to the last saved project value when the optimistic selection clears.
  const [models, select] = useOptimistic(project?.modelPreferences, (saved, edit: ModelEdit) =>
    ({ ...saved, [edit.scope]: edit.settings }))
  const [modelErrors, saveModel, savingModel] = useActionState(async (errors: ModelErrors, edit: ModelEdit) => {
    try {
      await setModelPreference(edit.projectId, edit.scope, edit.settings)
      return { ...errors, [edit.scope]: '' }
    } catch (e) {
      return { ...errors, [edit.scope]: message(e) }
    }
  }, {})
  const busy = saving || savingModel

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    window.graphit.codexStatus().then(setStatus).catch(() => setStatus(null))
    window.graphit.listProviders().then(setProviders).catch(e => setError(message(e)))
    return () => element.close()
  }, [])

  useLayoutEffect(() => {
    dialog.current?.querySelector('section:not([hidden]) [role=alert]')?.scrollIntoView({ block: 'nearest' })
  }, [error, canvasError, category])

  function edit(next?: Provider | 'new') {
    setError('')
    setClearKey(false)
    setHeaders(next && next !== 'new' ? next.headerNames.map(savedName => ({ id: savedName, savedName })) : [])
    setEditing(next)
  }

  async function change(operation: Promise<Provider[]>, removed?: string) {
    setSaving(true)
    setError('')
    try {
      setProviders(await operation)
      if (removed) {
        forgetProvider(removed)
        forgetProviderPreferences(removed)
      }
      edit()
    } catch (e) {
      setError(message(e))
    } finally {
      setSaving(false)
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

  async function saveCanvases(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const days = new FormData(event.currentTarget).get('days')
    setSaving(true)
    setCanvasError('')
    try {
      await setAutoCompleteDays(days ? Number(days) : undefined)
      close()
    } catch (e) {
      setCanvasError(message(e))
    } finally {
      setSaving(false)
    }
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
          <button aria-current={category === 'providers' ? 'page' : undefined} aria-controls="providers"
            disabled={busy} onClick={() => category === 'providers' ? edit() : setCategory('providers')}>
            <Plug />Providers
          </button>
          <button aria-current={category === 'canvases' ? 'page' : undefined} aria-controls="canvases"
            disabled={busy} onClick={() => setCategory('canvases')}>
            <Workflow />Canvases
          </button>
          <button aria-current={category === 'models' ? 'page' : undefined} aria-controls="default-models"
            disabled={busy || !project} onClick={() => setCategory('models')}>
            <Boxes />Default Models
          </button>
          <button aria-current={category === 'mcp' ? 'page' : undefined} aria-controls="mcp-server"
            disabled={busy} onClick={() => setCategory('mcp')}>
            <Server />MCP Server
          </button>
        </nav>
        <section id="providers" aria-labelledby="providers-title" hidden={category !== 'providers'}>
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
        <section id="canvases" aria-labelledby="canvases-title" hidden={category !== 'canvases'}>
          <form id="canvas-settings-form" autoComplete="off" onSubmit={saveCanvases}>
            <h3 id="canvases-title">Canvases</h3>
            <label>Days of inactivity before marking canvases done
              <input name="days" type="number" min={1} step={1} placeholder="Off"
                defaultValue={autoCompleteDays} disabled={busy} />
            </label>
            {canvasError && <div role="alert">{canvasError}</div>}
          </form>
          <footer>
            <button disabled={busy} onClick={close}>Cancel</button>
            <button className="run" form="canvas-settings-form" disabled={busy}>Save</button>
          </footer>
        </section>
        <section id="default-models" aria-labelledby="default-models-title" hidden={category !== 'models'}>
          <div className="default-models">
            <h3 id="default-models-title">Default Models</h3>
            {category === 'models' && project && defaults.map(({ scope, heading }) => (
              <div role="group" aria-label={heading} key={scope}>
                <ModelSettingsPicker projectId={project.id} heading={heading} providers={providers}
                  inheritCanvas={scope === 'agentNode'} value={models?.[scope]}
                  onChange={settings => startTransition(() => {
                    const edit = { projectId: project.id, scope, settings }
                    select(edit)
                    saveModel(edit)
                  })} />
                {modelErrors[scope] && <div ref={showModelError} role="alert">{modelErrors[scope]}</div>}
              </div>
            ))}
          </div>
        </section>
        <section id="mcp-server" aria-labelledby="mcp-server-title" hidden={category !== 'mcp'}>
          {category === 'mcp' && <McpSettings projects={projects} busy={busy} setSaving={setSaving} />}
        </section>
      </div>
    </dialog>
  )
}
