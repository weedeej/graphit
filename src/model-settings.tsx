import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronDown, Settings } from 'lucide-react'
import { InspectorPopover } from './inspector-popover'
import { initialEffort, rememberModelOptions, selectModel, supportedModelSettings } from './model-preferences'
import { isManagedProvider, type ModelCatalog, type ModelSettings, type Provider } from './shared'
import { message } from './workspace'
import './model-settings.css'

export type ModelSettingsProps = {
  projectId: string
  value?: ModelSettings
  inherited?: boolean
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

function modelOptions(catalog: ModelCatalog, value?: ModelSettings) {
  const { models, defaults } = catalog
  const provider = value?.provider
  const defaultModel = models.find(item => item.model === defaults.model)
  const currentModel = value?.model ?? (provider && isManagedProvider(provider) ? defaultModel?.model : undefined)
  const model = currentModel ? models.find(item => item.model === currentModel) : provider ? undefined : defaultModel
  const effort = initialEffort(catalog, model)
  const tier = model && model === defaultModel ? defaults.serviceTier ?? model.defaultServiceTier : model?.defaultServiceTier
  const tiers = model?.serviceTiers ?? []
  const speeds = model && (!provider || tiers.length)
    ? [{ id: 'default', name: 'Standard' }, ...tiers.filter(t => t.id !== 'default')] : []
  return { defaultModel, currentModel, model, effort, tier, speeds }
}

function SettingsFields({ projectId, value, onChange, disabled, catalog }: ModelSettingsProps & { catalog: ModelCatalog }) {
  const { models, defaults } = catalog
  const provider = value?.provider
  const { defaultModel, currentModel, model, effort, tier, speeds } = modelOptions(catalog, value)
  const modelEffort = currentModel ? effort : undefined

  function change(field: keyof ModelSettings, id: string) {
    if (field === 'model') {
      rememberModelOptions(projectId, value, catalog)
      onChange(id ? selectModel(projectId, provider, catalog, id) : {})
      return
    }
    const next = { ...value, [field]: id }
    if (!id) delete next[field]
    if (provider) next.model = currentModel
    const settings = supportedModelSettings(next, catalog)
    // Even clearing the last option for the implicit model updates that model's memory.
    rememberModelOptions(projectId, { model: defaults.model, ...settings }, catalog)
    onChange(settings)
  }

  function field(key: keyof ModelSettings, label: string, fallback: string | undefined, choices: Choice[]) {
    if (provider && !choices.length) return null
    const current = key === 'model' ? currentModel : value?.[key] ?? (key === 'effort' ? modelEffort : undefined)
    const selected = choices.find(item => item.id === current)
    return (
      <label>
        {label}
        <select value={current ?? ''} disabled={disabled || (!current && !choices.length)}
          title={selected?.name ?? current ?? fallback} onChange={event => change(key, event.target.value)}>
          {key === 'model' && provider && !current && <option value="" disabled>Select model</option>}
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
      {field('model', 'Model', provider ? undefined : inherited(defaultModel?.displayName ?? defaults.model),
        models.map(({ model, displayName }) => ({ id: model, name: displayName })))}
      {field('effort', 'Reasoning', modelEffort ? undefined : inherited(effort && effortName(effort)),
        model?.efforts?.map(id => ({ id, name: effortName(id) })) ?? [])}
      {field('serviceTier', 'Speed mode', inherited(speeds.find(item => item.id === tier)?.name), speeds)}
      {field('cyberAccessProgram', 'Cyber access', 'Automatic',
        model?.cyber?.map(id => ({ id, name: cyberNames[id] })) ?? [])}
    </>
  )
}

// Switching canvases remounts the toolbar. Reuse successful Codex metadata for display
// only. A picker still refreshes the catalog, or joins a discovery already in progress.
const catalogs = new Map<string, ModelCatalog>()
const pending = new Map<string, Promise<ModelCatalog>>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function listModels(projectId: string, provider?: string) {
  if (!window.graphit.listModels) return Promise.reject(new Error('No models available.'))
  if (provider && isManagedProvider(provider)) return window.graphit.listModels(projectId, provider)
  const key = JSON.stringify([projectId, provider])
  const loading = pending.get(key)
  if (loading) return loading
  const request = window.graphit.listModels(projectId, provider).then(result => {
    if (result.models.length) {
      catalogs.set(key, result)
      for (const listener of listeners) listener()
    }
    return result
  }).finally(() => pending.delete(key))
  pending.set(key, request)
  return request
}

function useModelCatalog(projectId: string, provider: string | undefined, list: boolean, selected: Provider | undefined,
  onLegacyDefault?: (settings: ModelSettings) => void) {
  const [catalog, setCatalog] = useState<ModelCatalog>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const acceptDefault = useEffectEvent((result: ModelCatalog) => {
    const model = result.defaults.model
    if (onLegacyDefault && provider && model && result.models.some(item => item.model === model)) {
      onLegacyDefault(selectModel(projectId, provider, result, model))
    }
  })
  useLayoutEffect(() => {
    setCatalog(undefined)
    setError('')
    if (!list) return
    let active = true
    listModels(projectId, provider).then(result => {
      if (!active) return
      if (!result.models.length) return setError('No models available.')
      setCatalog(result)
      acceptDefault(result)
    }).catch(e => { if (active) setError(message(e)) })
    return () => { active = false }
  }, [projectId, provider, list, selected, attempt])
  return { catalog, error, retry: () => setAttempt(n => n + 1) }
}

export function useProviderList(saved?: Provider[]) {
  const [providers, setProviders] = useState<Provider[]>()
  const [error, setError] = useState('')
  useLayoutEffect(() => {
    if (saved || !window.graphit.listProviders) return
    // Don't overwrite a newer publication if the initial request finishes late.
    let loading = true
    const unsubscribe = window.graphit.onSettingsChanged?.(change => {
      if (change.kind !== 'providers') return
      loading = false
      setProviders(change.providers)
      setError('')
    })
    window.graphit.listProviders().then(list => {
      if (loading) setProviders(list)
    }).catch(e => { if (loading) setError(message(e)) })
    return () => {
      loading = false
      unsubscribe?.()
    }
  }, [saved])
  return { providers: saved ?? providers, setProviders, error, setError }
}

type PickerProps = ModelSettingsProps & { heading?: string; inheritCanvas?: boolean; providers?: Provider[] }

function SettingsPanel({ projectId, value, inherited, onChange, disabled, heading, inheritCanvas, providers: saved }: PickerProps) {
  const panel = useRef<HTMLDivElement>(null)
  const providerField = useRef<HTMLSelectElement>(null)
  const namedField = useRef<HTMLInputElement>(null)
  const { providers, error: providerError } = useProviderList(saved)
  const [draft, setDraft] = useState<{ provider?: string; named?: string }>()
  const canvas = inheritCanvas && !draft && !value
  const provider = draft ? draft.provider : value?.provider
  const managed = provider && isManagedProvider(provider)
  const named = draft ? draft.named : managed ? undefined : provider
  const manual = named !== undefined
  const choice = canvas ? 'canvas' : manual ? 'manual' : provider ?? ''
  const selected = providers?.find(item => item.id === provider)
  const current = provider === value?.provider ? value : { provider }
  const list = !canvas && (!manual || named.trim() === provider)
  const acceptLegacy = draft && managed && selected && !manual && !disabled && !current?.model
  const loadingProvider = managed && !providers && !providerError && !!window.graphit.listProviders
  const { catalog, error, retry } = useModelCatalog(projectId, provider, list && !loadingProvider, selected,
    acceptLegacy ? update : undefined)
  // A controlled value can change elsewhere while a model list is pending.
  useLayoutEffect(() => {
    setDraft(undefined)
  }, [disabled, !!value, value?.provider, value?.model, value?.effort, value?.serviceTier, value?.cyberAccessProgram])

  function update(next?: ModelSettings) {
    // Native popovers close before their toggle event unmounts this panel.
    const popover = panel.current?.closest('[popover]')
    if (disabled || (popover && !popover.matches(':popover-open'))) return
    setDraft(undefined)
    onChange(next)
  }

  function focusProvider() {
    if (heading) (namedField.current ?? providerField.current)?.focus()
  }

  return (
    <div ref={panel} className="model-settings">
      <div className="model-settings-head">
        {heading ? <h4>{heading}</h4> : <strong>Model settings</strong>}
        <button type="button" disabled={disabled || (!draft && (inherited ?? !value))} onClick={() => {
          if (inherited) setDraft(undefined)
          else update()
          if (heading) providerField.current?.focus()
        }}>Reset</button>
      </div>
      <label>Provider
        <select ref={providerField} disabled={disabled} value={choice} onChange={event => {
          const id = event.target.value
          if (!managed || !providers || selected) rememberModelOptions(projectId, current, catalog)
          if (inheritCanvas && id === 'canvas') update()
          else if (!id) update({})
          else setDraft(id === 'manual' ? { named: '' } : { provider: id })
        }}>
          {inheritCanvas && <option value="canvas">Canvas</option>}
          <option value="">Default (Codex config)</option>
          {managed && !selected && <option value={provider} disabled>
            {providers ? 'Unavailable provider' : provider}
          </option>}
          {providers?.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
          <option value="manual">Named Codex provider</option>
        </select>
        <ChevronDown />
      </label>
      {!saved && providerError && <div role="alert">{providerError}</div>}
      {manual && <label>Responses provider ID
        <input ref={namedField} disabled={disabled} value={named}
          onChange={event => setDraft({ provider, named: event.target.value })} />
      </label>}
      {manual && !list && <button type="button" disabled={disabled || !named.trim()} onClick={() => {
        rememberModelOptions(projectId, current)
        setDraft({ provider: named.trim(), named })
        focusProvider()
      }}>List models</button>}
      {list && error && <>
        <div role="alert">{error}</div>
        <button type="button" disabled={disabled} onClick={() => { retry(); focusProvider() }}>Retry</button>
      </>}
      {list && !error && !catalog && <div role="status">Loading models…</div>}
      {list && catalog && <SettingsFields projectId={projectId} value={current} onChange={update}
        catalog={catalog} disabled={disabled} />}
    </div>
  )
}

export function ModelSettingsPicker(props: PickerProps) {
  return <SettingsPanel key={props.projectId} {...props} />
}

export function ModelSettingsButton(props: ModelSettingsProps) {
  return (
    <InspectorPopover label="Model settings" icon={<Settings />} className="model-settings" disabled={props.disabled}>
      <ModelSettingsPicker {...props} />
    </InspectorPopover>
  )
}

function canvasSummary(value?: ModelSettings, catalog: ModelCatalog = { defaults: {}, models: [] }) {
  const { model, effort, tier, speeds } = modelOptions(catalog, value)
  const name = model?.displayName ?? value?.model ?? catalog.defaults.model ?? 'Default'
  const reasoning = value?.effort ?? effort
  const speed = value?.serviceTier ?? tier
  const speedName = speeds.find(item => item.id === speed)?.name ?? (speed === 'default' ? 'Standard' : speed)
  const cyber = value?.cyberAccessProgram
  return [
    name,
    reasoning ? effortName(reasoning) : model?.efforts?.length ? 'Default' : undefined,
    speedName ?? (model?.serviceTiers?.length ? 'Default' : undefined),
    cyber ? cyberNames[cyber] : model?.cyber?.length ? 'Automatic' : undefined,
  ].filter(Boolean).join(' · ')
}

export function CanvasModelSettingsButton(props: ModelSettingsProps) {
  const { projectId, value } = props
  const provider = value?.provider
  const catalog = useSyncExternalStore(subscribe, () => catalogs.get(JSON.stringify([projectId, provider])))
  useEffect(() => {
    // Managed providers list IDs only. Never send credentials just to draw the toolbar.
    if (catalog || (provider && isManagedProvider(provider)) || !window.graphit.listModels) return
    listModels(projectId, provider).catch(() => { /* Show the saved choice. The picker offers Retry. */ })
  }, [projectId, provider, catalog])
  const summary = canvasSummary(value, catalog)
  return (
    <InspectorPopover label="Canvas model settings" description={summary} className="model-settings" disabled={props.disabled}
      icon={<><Settings /><span className="canvas-model-summary">{summary}</span></>}>
      <ModelSettingsPicker {...props} />
    </InspectorPopover>
  )
}
