import { useEffect, useId, useRef, useState } from 'react'
import { ChevronDown, Settings } from 'lucide-react'
import { isManagedProvider, type ModelCatalog, type ModelSettings, type Provider } from './shared'
import { message } from './workspace'
import './model-settings.css'

type SettingsProps = {
  projectId: string
  value?: ModelSettings
  onChange: (value: ModelSettings | undefined) => void
  disabled?: boolean
}

const cyberNames = { standard: 'Standard', daybreakBlue: 'Daybreak Blue', daybreakRed: 'Daybreak Red' }

function effortName(id: string) {
  return id === 'xhigh' ? 'Extra high' : id.charAt(0).toUpperCase() + id.slice(1)
}

function inherited(name?: string) {
  return name ? 'Default (' + name + ')' : 'Default'
}

type Choice = { id: string; name: string }

function SettingsFields({ value, onChange, catalog }: Pick<SettingsProps, 'value' | 'onChange'> & { catalog: ModelCatalog }) {
  const { models, defaults } = catalog
  const defaultModel = models.find(item => item.model === defaults.model)
  const model = value?.model ? models.find(item => item.model === value.model) : defaultModel
  const modelEffort = value?.model ? model?.defaultEffort : undefined
  const tier = defaults.serviceTier ?? model?.defaultServiceTier
  const speeds = model ? [{ id: 'default', name: 'Standard' }, ...model.serviceTiers.filter(t => t.id !== 'default')] : []

  function change(field: keyof ModelSettings, id: string) {
    const next = { ...value, [field]: id }
    if (!id) delete next[field]
    const selected = models.find(item => item.model === (next.model ?? defaults.model))
    // An explicit model needs its own effort, including on a continuing chat thread.
    if (field === 'model' && value?.model && next.effort === model?.defaultEffort) delete next.effort
    if (!next.effort || !selected?.efforts.includes(next.effort)) {
      if (next.model && selected?.defaultEffort) next.effort = selected.defaultEffort
      else delete next.effort
    }
    if (next.serviceTier !== 'default' && !selected?.serviceTiers.some(t => t.id === next.serviceTier)) delete next.serviceTier
    if (!next.cyberAccessProgram || !selected?.cyber.includes(next.cyberAccessProgram)) delete next.cyberAccessProgram
    onChange(Object.keys(next).length ? next : undefined)
  }

  function field(key: keyof ModelSettings, label: string, fallback: string | undefined, choices: Choice[]) {
    const current = value?.[key] ?? (key === 'effort' ? modelEffort : undefined)
    const selected = choices.find(item => item.id === current)
    return (
      <label>
        {label}
        <select value={current ?? ''} disabled={!current && !choices.length}
          title={selected?.name ?? current ?? fallback} onChange={event => change(key, event.target.value)}>
          {fallback && <option value="">{fallback}</option>}
          {current && !selected && <option disabled value={current}>{current}</option>}
          {choices.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
        <ChevronDown />
      </label>
    )
  }

  return (
    <>
      {field('model', 'Model', inherited(defaultModel?.displayName ?? defaults.model),
        models.map(({ model, displayName }) => ({ id: model, name: displayName })))}
      {field('effort', 'Reasoning', modelEffort ? undefined : inherited(defaults.effort && effortName(defaults.effort)),
        model?.efforts.map(id => ({ id, name: effortName(id) })) ?? [])}
      {field('serviceTier', 'Speed mode', inherited(speeds.find(item => item.id === tier)?.name), speeds)}
      {field('cyberAccessProgram', 'Cyber access', 'Automatic',
        model?.cyber.map(id => ({ id, name: cyberNames[id] })) ?? [])}
    </>
  )
}

function SettingsPanel({ projectId, value, onChange }: SettingsProps) {
  const [providers, setProviders] = useState<Provider[]>()
  const [providerError, setProviderError] = useState('')
  const [named, setNamed] = useState(false)
  const managed = value?.provider && isManagedProvider(value.provider)
  const selected = providers?.find(provider => provider.id === value?.provider)
  const manual = named || (!!value?.provider && !managed)
  const [catalog, setCatalog] = useState<ModelCatalog>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    window.graphit.listProviders().then(setProviders).catch(e => setProviderError(message(e)))
  }, [])
  useEffect(() => {
    let active = true
    window.graphit.listModels(projectId).then(result => {
      if (!active) return
      if (result.models.length) setCatalog(result)
      else setError('No models available.')
    }).catch(e => { if (active) setError(message(e)) })
    return () => { active = false }
  }, [projectId, attempt])

  return (
    <>
      <div className="model-settings-head">
        <strong>Model settings</strong>
        <button type="button" disabled={!value && !manual} onClick={() => { setNamed(false); onChange(undefined) }}>Reset</button>
      </div>
      <label>Provider
        <select value={manual ? 'manual' : value?.provider ?? ''} onChange={event => {
          const id = event.target.value
          setNamed(id === 'manual')
          onChange(id && id !== 'manual' ? { provider: id } : undefined)
        }}>
          <option value="">Default (Codex config)</option>
          {managed && !selected && <option value={value?.provider} disabled>
            {providers ? 'Unavailable provider' : value?.provider}
          </option>}
          {providers?.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
          <option value="manual">Named Codex provider</option>
        </select>
        <ChevronDown />
      </label>
      {providerError && <div role="alert">{providerError}</div>}
      {manual && <label>Responses provider ID
        <input value={value?.provider ?? ''}
          onChange={event => {
            const provider = event.target.value
            onChange(provider ? { provider, model: value?.provider ? value.model : undefined } : undefined)
          }} />
      </label>}
      {value?.provider ? <label>Model ID
        <input value={value.model ?? ''} placeholder={selected?.model ?? 'Provider model ID'}
          onChange={event => onChange({ provider: value.provider, model: event.target.value || undefined })} />
      </label> : manual ? null : catalog ? <SettingsFields catalog={catalog} value={value} onChange={onChange} />
        : error ? <>
          <div role="alert">{error}</div>
          <button type="button" onClick={() => { setError(''); setAttempt(n => n + 1) }}>Retry</button>
        </> : <div role="status">Loading models…</div>}
    </>
  )
}

export function ModelSettingsButton(props: SettingsProps) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (open && props.disabled) panel.current?.hidePopover()
  }, [open, props.disabled])

  return (
    <>
      <button type="button" className="model-settings-button" title="Model settings" aria-label="Model settings"
        popoverTarget={id} aria-haspopup="dialog" aria-expanded={open} disabled={props.disabled}
        onKeyDown={event => { if (open) event.stopPropagation() }}>
        <Settings />
      </button>
      <div id={id} ref={panel} className="dropdown model-settings" role="dialog" aria-label="Model settings" popover="auto"
        tabIndex={-1} onKeyDown={event => event.stopPropagation()}
        onBlur={({ currentTarget, relatedTarget }) => {
          if (relatedTarget instanceof HTMLButtonElement && relatedTarget.popoverTargetElement === currentTarget) return
          if (relatedTarget && !currentTarget.contains(relatedTarget)) currentTarget.hidePopover()
        }}
        onClick={event => {
          // Reset and Retry both disable or remove the focused button.
          if (event.target instanceof HTMLButtonElement) event.currentTarget.focus()
        }}
        onToggle={event => {
          const visible = event.newState === 'open'
          setOpen(visible)
          if (visible) event.currentTarget.focus()
        }}>
        {open && !props.disabled && <SettingsPanel key={props.projectId} {...props} />}
      </div>
    </>
  )
}
