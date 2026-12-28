import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { saveJson } from './graph-store'
import { isManagedProvider, type ModelCatalog, type Provider, type ProviderInput } from './shared'

type KeyStorage = Pick<Electron.SafeStorage, 'isEncryptionAvailable' | 'getSelectedStorageBackend' |
  'encryptString' | 'decryptString'>
type StoredProvider = Omit<Provider, 'hasApiKey' | 'headerNames'> & {
  encryptedKey?: string
  headers?: { name: string; encryptedValue: string }[]
}
export type ResolveProvider = (id: string) => {
  name: string; baseUrl: string; model?: string; apiKey?: string; headers?: Record<string, string>
}

// An automatic handoff must keep the initiating turn's endpoint and account.
export function boundProvider(resolve?: ResolveProvider): ResolveProvider | undefined {
  if (!resolve) return
  let initial: { id: string; provider: ReturnType<ResolveProvider> } | undefined
  return id => {
    const provider = resolve(id)
    initial ??= { id, provider }
    if (id !== initial.id || !isDeepStrictEqual(initial.provider, provider)) {
      throw new Error('Provider settings changed during the task. Review the provider and try again.')
    }
    return provider
  }
}

function required(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Enter a ' + field + '.')
  return value.trim()
}

function endpoint(value: unknown) {
  const raw = required(value, 'base URL')
  const url = URL.parse(raw)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(raw)) {
    throw new Error('Enter an HTTP or HTTPS base URL without credentials, query parameters or fragments.')
  }
  return url.href.replace(/\/+$/, '')
}

function find(providers: StoredProvider[], id: unknown) {
  const provider = providers.find(item => item.id === id)
  if (!provider) throw new Error('Provider unavailable. Choose another provider in Model settings.')
  return provider
}

// The HTTP clients set request routing and framing for both discovery and inference.
const reservedHeaders = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade',
  'expect', 'keep-alive', 'te', 'trailer', 'proxy-authorization', 'proxy-connection'])

function headerName(value: unknown) {
  const name = required(value, 'header name')
  try {
    validateHeaderName(name)
  } catch {
    throw new Error('Invalid header name.')
  }
  if (reservedHeaders.has(name.toLowerCase())) throw new Error('This header is reserved by the HTTP client.')
  return name
}

// This profile store is separate from project documents, snapshots and Codex's own configuration.
export class ProviderStore {
  private readonly path: string

  constructor(profile: string, private readonly keys: KeyStorage) {
    this.path = join(profile, 'providers.json')
  }

  private read(): StoredProvider[] {
    try {
      const rows = JSON.parse(readFileSync(this.path, 'utf8'))
      if (!Array.isArray(rows)) throw new Error()
      return rows.map(({ id, name, baseUrl, model, encryptedKey, headers }: StoredProvider) => {
        if (typeof id !== 'string' || !isManagedProvider(id) ||
            (encryptedKey !== undefined && typeof encryptedKey !== 'string')) throw new Error()
        if (headers !== undefined && (!Array.isArray(headers) ||
            headers.some(h => !h.encryptedValue || typeof h.encryptedValue !== 'string' || headerName(h.name) !== h.name))) {
          throw new Error()
        }
        return { id, name: required(name, 'provider name'), baseUrl: endpoint(baseUrl),
          ...(model === undefined ? {} : { model: required(model, 'model ID') }), encryptedKey, headers }
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new Error('Could not open the saved providers at ' + this.path)
    }
  }

  list(): Provider[] {
    return this.read().map(({ encryptedKey, headers, ...provider }) =>
      ({ ...provider, hasApiKey: !!encryptedKey, headerNames: headers?.map(h => h.name) ?? [] }))
  }

  private checkStorage() {
    if (!this.keys.isEncryptionAvailable() ||
        (process.platform === 'linux' && this.keys.getSelectedStorageBackend() === 'basic_text')) {
      throw new Error('Secure storage is unavailable for provider credentials.')
    }
  }

  private encrypt(value: string) {
    this.checkStorage()
    try {
      validateHeaderValue('credential', value)
    } catch {
      throw new Error('Invalid characters in provider credentials.')
    }
    return this.keys.encryptString(value).toString('base64')
  }

  private decrypt(value: string) {
    this.checkStorage()
    try {
      return this.keys.decryptString(Buffer.from(value, 'base64'))
    } catch {
      throw new Error('Could not unlock saved credentials. Re-enter them in Settings.')
    }
  }

  save(input: unknown) {
    if (!input || typeof input !== 'object') throw new Error('Invalid provider.')
    const { id, name, baseUrl, apiKey, headers } = input as ProviderInput
    const rows = this.read()
    const previous = id === undefined ? undefined : find(rows, id)
    const provider: StoredProvider = {
      id: previous?.id ?? 'graphit_' + randomUUID(),
      name: required(name, 'provider name'), baseUrl: endpoint(baseUrl), model: previous?.model,
    }
    if (rows.some(row => row !== previous && row.name.toLowerCase() === provider.name.toLowerCase())) {
      throw new Error('A provider with that name already exists.')
    }
    const changedOrigin = previous && new URL(previous.baseUrl).origin !== new URL(provider.baseUrl).origin
    if (apiKey !== undefined) {
      if (typeof apiKey !== 'string' || /[\r\n]/.test(apiKey)) throw new Error('Invalid API key.')
      if (apiKey.trim()) provider.encryptedKey = this.encrypt(apiKey.trim())
    } else if (previous?.encryptedKey) {
      if (changedOrigin) {
        throw new Error('Enter a new API key or clear the saved key before changing the provider origin.')
      }
      provider.encryptedKey = previous.encryptedKey
    }
    if (headers !== undefined && !Array.isArray(headers)) throw new Error('Invalid provider headers.')
    const seen = new Set<string>()
    provider.headers = (headers ?? previous?.headers?.map(({ name }) => ({ name, value: undefined })) ?? []).map(row => {
      const name = headerName(row?.name)
      const key = name.toLowerCase()
      if (seen.has(key)) throw new Error('Duplicate header name.')
      seen.add(key)
      if (key === 'authorization' && provider.encryptedKey) {
        throw new Error('Clear the API key to use a custom Authorization header.')
      }
      if (row.value !== undefined) {
        return { name, encryptedValue: this.encrypt(required(row.value, 'header value')) }
      }
      const saved = previous?.headers?.find(h => h.name.toLowerCase() === key)
      if (!saved) throw new Error('Enter a header value.')
      if (changedOrigin) throw new Error('Re-enter or remove saved headers before changing the provider origin.')
      return { name, encryptedValue: saved.encryptedValue }
    })
    if (previous) rows[rows.indexOf(previous)] = provider
    else rows.push(provider)
    saveJson(this.path, rows)
    return this.list()
  }

  delete(id: unknown) {
    const rows = this.read()
    const removed = find(rows, id)
    saveJson(this.path, rows.filter(row => row !== removed))
    return this.list()
  }

  resolve: ResolveProvider = id => {
    const { name, baseUrl, model, encryptedKey, headers } = find(this.read(), id)
    return { name, baseUrl, model, apiKey: encryptedKey && this.decrypt(encryptedKey),
      headers: headers?.length ? Object.fromEntries(headers.map(h => [h.name, this.decrypt(h.encryptedValue)])) : undefined }
  }

  async listModels(id: string): Promise<ModelCatalog> {
    const provider = this.resolve(id)
    const headers = new Headers(provider.headers)
    if (provider.apiKey) headers.set('Authorization', 'Bearer ' + provider.apiKey)
    let response: Response
    try {
      response = await fetch(provider.baseUrl + '/models', { headers, redirect: 'error' })
    } catch {
      throw new Error('Could not reach the provider’s model list.')
    }
    // Gateways can echo credentials in their errors. Only expose the status and model IDs.
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Could not list models (HTTP ' + response.status + ').')
    }
    const result = await response.json().catch(() => null)
    if (!Array.isArray(result?.data)) throw new Error('Invalid model list returned by provider.')
    // A successful response can also echo a request header or just its token.
    // Drop such IDs entirely so they cannot be selected or saved in a graph.
    const secrets = [...headers.values()]
    const credential = headers.get('authorization')?.match(/^\S+\s+(.+)$/)?.[1]
    if (credential) secrets.push(credential)
    const safeModel = (model: string) => !secrets.some(secret => model.includes(secret))
    const ids = new Set<string>()
    for (const item of result.data) {
      const model = typeof item?.id === 'string' && item.id.trim()
      if (model && safeModel(model)) ids.add(model)
    }
    return {
      defaults: provider.model && safeModel(provider.model) ? { model: provider.model } : {},
      models: [...ids].map(model => ({ model, displayName: model, efforts: [], serviceTiers: [], cyber: [] })),
    }
  }
}
