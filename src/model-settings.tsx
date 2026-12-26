import { useEffect, useId, useRef, useState } from 'react'
import { ChevronDown, Settings } from 'lucide-react'
import { rememberModelSettings, saveTaskPreferences, taskPreferences, type TaskPreference } from './model-preferences'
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

function TaskPreferences({ projectId, provider, catalog, providers }: {
  projectId: string
  provider?: string
  catalog?: ModelCatalog
  providers?: Provider[]
}) {
  const [rules, setRules] = useState(() => taskPreferences(projectId))
  const [text, setText] = useState('')
  const [model, setModel] = useState('')
  const [error, setError] = useState('')
  const match = text.trim()
  const existing = rules.findIndex(rule =>
    rule.settings.provider === provider && rule.text.toLowerCase() === match.toLowerCase())

  function save(next: TaskPreference[]) {
    try {
      saveTaskPreferences(projectId, next)
      setRules(next)
      setError('')
      return true
    } catch (e) {
      setError(message(e))
      return false
    }
  }

  function apply() {
    const effort = provider ? undefined : catalog?.models.find(item => item.model === model)?.defaultEffort
    const rule = { text: match, settings: { provider, model, effort } }
    const next = [...rules]
    if (existing < 0) next.push(rule)
    else next[existing] = rule
    if (save(next)) {
      setText('')
      setModel('')
    }
  }

  return (
    <details className="task-preferences">
      <summary>Project task preferences</summary>
      {rules.map(({ text, settings }, index) => {
        const name = providers?.find(item => item.id === settings.provider)?.name
        const source = name ?? settings.provider ?? 'Codex config'
        const models = settings.provider === provider ? catalog?.models : undefined
        const displayName = models?.find(item => item.model === settings.model)?.displayName
        const target = displayName ?? (models ? 'Unavailable (' + settings.model + ')' : settings.model)
        return (
          <div className="task-preference" key={index}>
            <span>{text} → {source} / {target}</span>
            <button type="button" aria-label={'Remove ' + text + ' from ' + source}
              onClick={() => save(rules.filter((_, i) => i !== index))}>Remove</button>
          </div>
        )
      })}
      {catalog && <>
        <label>Task contains
          <input value={text} onChange={event => setText(event.target.value)} />
        </label>
        <label>Task model
          <select value={model} onChange={event => setModel(event.target.value)}>
            <option value="" disabled>Select model</option>
            {catalog.models.map(item => <option key={item.model} value={item.model}>{item.displayName}</option>)}
          </select>
          <ChevronDown />
        </label>
        <button type="button" disabled={!match || !model} onClick={apply}>
          {existing < 0 ? 'Add preference' : 'Update preference'}
        </button>
      </>}
      {error && <div role="alert">{error}</div>}
    </details>
  )
}

function ModelList({ projectId, value, onChange, rememberDefault, providers }: SettingsProps & {
  rememberDefault: boolean
  providers?: Provider[]
}) {
  const provider = value?.provider
  const [catalog, setCatalog] = useState<ModelCatalog>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    window.graphit.listModels(projectId, provider).then(result => {
      if (!active) return
      if (!result.models.length) return setError('No models available.')
      // Legacy providers can already have a valid selection without a Model change event.
      const model = result.defaults.model
      if (rememberDefault && provider && model && result.models.some(item => item.model === model)) {
        rememberModelSettings(projectId, { provider, model })
      }
      setCatalog(result)
    }).catch(e => { if (active) setError(message(e)) })
    return () => { active = false }
  }, [projectId, provider, attempt, rememberDefault])

  const preferences = <TaskPreferences projectId={projectId} provider={provider} providers={providers} catalog={catalog} />
  if (error) return <>
    <div role="alert">{error}</div>
    <button type="button" onClick={() => { setError(''); setAttempt(n => n + 1) }}>Retry</button>
    {preferences}
  </>
  if (!catalog) return <div role="status">Loading models…</div>
  if (!provider) return <>
    <SettingsFields catalog={catalog} value={value} onChange={onChange} />
    {preferences}
  </>
  const current = value?.model ?? (isManagedProvider(provider) ? catalog.defaults.model : undefined)
  return <>
    <label>Model
      <select value={current ?? ''} onChange={event => onChange({ provider, model: event.target.value })}>
        {!current && <option value="" disabled>Select model</option>}
        {current && !catalog.models.some(item => item.model === current) &&
          <option value={current} disabled>{current}</option>}
        {catalog.models.map(({ model, displayName }) => <option key={model} value={model}>{displayName}</option>)}
      </select>
      <ChevronDown />
    </label>
    {preferences}
  </>
}

function SettingsPanel({ projectId, value, onChange }: SettingsProps) {
  const [providers, setProviders] = useState<Provider[]>()
  const [providerError, setProviderError] = useState('')
  const managed = value?.provider && isManagedProvider(value.provider)
  const selected = providers?.find(provider => provider.id === value?.provider)
  const [named, setNamed] = useState(managed ? undefined : value?.provider)
  const [picked, setPicked] = useState<string>()
  const manual = named !== undefined
  useEffect(() => {
    window.graphit.listProviders().then(setProviders).catch(e => setProviderError(message(e)))
  }, [])

  function update(next?: ModelSettings) {
    rememberModelSettings(projectId, next)
    onChange(next)
  }

  return (
    <>
      <div className="model-settings-head">
        <strong>Model settings</strong>
        <button type="button" disabled={!value && !manual} onClick={() => { setNamed(undefined); update() }}>Reset</button>
      </div>
      <label>Provider
        <select value={manual ? 'manual' : value?.provider ?? ''} onChange={event => {
          const id = event.target.value
          setPicked(id)
          setNamed(id === 'manual' ? '' : undefined)
          if (id !== 'manual') update(id ? { provider: id } : undefined)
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
        <input value={named} onChange={event => setNamed(event.target.value)} />
      </label>}
      {manual && named.trim() !== value?.provider
        ? <button type="button" disabled={!named.trim()} onClick={() => update({ provider: named.trim() })}>List models</button>
        : <ModelList key={value?.provider ?? ''} projectId={projectId} value={value} onChange={update}
          providers={providers} rememberDefault={!!managed && picked === value?.provider} />}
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
