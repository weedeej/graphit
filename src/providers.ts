import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { saveJson } from './graph-store'
import { isManagedProvider, type Provider, type ProviderInput } from './shared'

type KeyStorage = Pick<Electron.SafeStorage, 'isEncryptionAvailable' | 'getSelectedStorageBackend' |
  'encryptString' | 'decryptString'>
type StoredProvider = Omit<Provider, 'hasApiKey'> & { encryptedKey?: string }
export type ResolveProvider = (id: string) => { name: string; baseUrl: string; model: string; apiKey?: string }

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
      return rows.map(({ id, name, baseUrl, model, encryptedKey }) => {
        if (typeof id !== 'string' || !isManagedProvider(id) ||
            (encryptedKey !== undefined && typeof encryptedKey !== 'string')) throw new Error()
        return { id, name: required(name, 'provider name'), baseUrl: endpoint(baseUrl),
          model: required(model, 'model ID'), encryptedKey }
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new Error('Could not open the saved providers at ' + this.path)
    }
  }

  list(): Provider[] {
    return this.read().map(({ encryptedKey, ...provider }) => ({ ...provider, hasApiKey: !!encryptedKey }))
  }

  private checkStorage() {
    if (!this.keys.isEncryptionAvailable() ||
        (process.platform === 'linux' && this.keys.getSelectedStorageBackend() === 'basic_text')) {
      throw new Error('Secure storage is unavailable for provider API keys.')
    }
  }

  save(input: unknown) {
    if (!input || typeof input !== 'object') throw new Error('Invalid provider.')
    const { id, name, baseUrl, model, apiKey } = input as ProviderInput
    const rows = this.read()
    const previous = id === undefined ? undefined : find(rows, id)
    const provider: StoredProvider = {
      id: previous?.id ?? 'graphit_' + randomUUID(),
      name: required(name, 'provider name'), baseUrl: endpoint(baseUrl), model: required(model, 'model ID'),
    }
    if (rows.some(row => row !== previous && row.name.toLowerCase() === provider.name.toLowerCase())) {
      throw new Error('A provider with that name already exists.')
    }
    if (apiKey !== undefined) {
      if (typeof apiKey !== 'string' || /[\r\n]/.test(apiKey)) throw new Error('Invalid API key.')
      if (apiKey.trim()) {
        this.checkStorage()
        provider.encryptedKey = this.keys.encryptString(apiKey.trim()).toString('base64')
      }
    } else if (previous?.encryptedKey) {
      if (new URL(previous.baseUrl).origin !== new URL(provider.baseUrl).origin) {
        throw new Error('Enter a new API key or clear the saved key before changing the provider origin.')
      }
      provider.encryptedKey = previous.encryptedKey
    }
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
    const { name, baseUrl, model, encryptedKey } = find(this.read(), id)
    if (!encryptedKey) return { name, baseUrl, model }
    this.checkStorage()
    try {
      return { name, baseUrl, model, apiKey: this.keys.decryptString(Buffer.from(encryptedKey, 'base64')) }
    } catch {
      throw new Error('Could not unlock the saved API key. Re-enter it in Settings.')
    }
  }
}
