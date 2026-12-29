import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Check, Copy, KeyRound, Plus, Trash2 } from 'lucide-react'
import { projectName, type McpServerStatus, type Project } from './shared'
import { message } from './workspace'

function CopyField({ label, value, autoFocus }: { label: string; value: string; autoFocus?: boolean }) {
  const field = useRef<HTMLTextAreaElement>(null)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  async function copy() {
    setError('')
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
    } catch (e) {
      field.current?.select()
      setError(message(e))
    }
  }
  const action = copied ? 'Copied' : 'Copy ' + label
  return <>
    <div className="mcp-value">
      <textarea ref={field} aria-label={label} value={value} readOnly autoFocus={autoFocus}
        onFocus={event => event.target.select()} />
      <button aria-label={action} title={action} onClick={copy} onBlur={() => setCopied(false)}>
        {copied ? <Check /> : <Copy />}
      </button>
    </div>
    {error && <div role="alert" ref={showError}>{error}</div>}
  </>
}

type McpSettingsProps = {
  projects: Project[]
  busy: boolean
  setSaving: (busy: boolean) => void
}

export function McpSettings({ projects, busy, setSaving }: McpSettingsProps) {
  const [status, setStatus] = useState<McpServerStatus>()
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  const [all, setAll] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [token, setToken] = useState<string>()

  useEffect(() => {
    window.graphit.mcpServerStatus().then(setStatus).catch(e => setError(message(e)))
  }, [])

  const names = new Map(projects.map(project => [project.id, projectName(project)]))
  const counts = new Map<string, number>()
  for (const name of names.values()) counts.set(name, (counts.get(name) ?? 0) + 1)
  for (const project of projects) {
    if (counts.get(projectName(project)) !== 1) names.set(project.id, project.folder || project.id)
  }

  async function change(operation: () => Promise<void>) {
    setSaving(true)
    setError('')
    try {
      await operation()
    } catch (e) {
      setError(message(e))
    } finally {
      setSaving(false)
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!status || busy || (!all && !selected.length)) return
    void change(async () => {
      const { key, token } = await window.graphit.createMcpKey(all ? 'all' : selected)
      setStatus({ ...status, keys: [key, ...status.keys] })
      setToken(token)
      setCreating(false)
    })
  }

  function revoke(id: string) {
    if (!status || busy || !window.confirm('Revoke authorization key “' + id + '”?')) return
    void change(async () => {
      await window.graphit.revokeMcpKey(id)
      setStatus({ ...status, keys: status.keys.filter(key => key.id !== id) })
    })
  }

  if (creating) return <>
    <form id="mcp-key-form" onSubmit={create}>
      <h3 id="mcp-server-title">Create authorization key</h3>
      <label className="check">
        <input type="checkbox" checked={all} disabled={busy} autoFocus
          onChange={event => setAll(event.target.checked)} />All projects
      </label>
      {projects.map(({ id, folder }) => (
        <label key={id} className="check" title={folder}>
          <input type="checkbox" disabled={busy || all} checked={all || selected.includes(id)}
            onChange={event => setSelected(event.target.checked ? [...selected, id] : selected.filter(p => p !== id))} />
          {names.get(id)}
        </label>
      ))}
      {error && <div role="alert" ref={showError}>{error}</div>}
    </form>
    <footer>
      <button disabled={busy} onClick={() => { setError(''); setCreating(false) }}>Cancel</button>
      <button className="run" form="mcp-key-form" disabled={busy || (!all && !selected.length)}>Create key</button>
    </footer>
  </>

  return <>
    <div className="mcp-settings">
      <h3 id="mcp-server-title">MCP Server</h3>
      {status?.error && <div role="alert">{status.error}</div>}
      <div className="mcp-urls">
        {status?.urls.map(url => <CopyField key={url} label="server URL" value={url} />)}
      </div>
      <div className="headers-title">
        <h4>Authorization Keys</h4>
        {!token && <button disabled={!status || !!status.error || busy} onClick={() => {
          setError('')
          setSelected([])
          setAll(false)
          setCreating(true)
        }}><Plus />Create key</button>}
      </div>
      {error && <div role="alert" ref={showError}>{error}</div>}
      {token ? <CopyField label="authorization key" value={token} autoFocus /> : status?.keys.map(({ id, projectIds }) => (
        <div key={id} className="mcp-key">
          <KeyRound />
          <code title={id}>{id}</code>
          <span>{projectIds === 'all' ? 'All projects' : projectIds.map(p => names.get(p) ?? p).join(', ')}</span>
          <button className="stop" title="Revoke key" aria-label={'Revoke key ' + id}
            disabled={busy} onClick={() => revoke(id)}><Trash2 /></button>
        </div>
      ))}
    </div>
    {token && <footer><button className="run" onClick={() => setToken(undefined)}>Done</button></footer>}
  </>
}

function showError(alert: HTMLDivElement | null) {
  alert?.scrollIntoView({ block: 'nearest' })
}
