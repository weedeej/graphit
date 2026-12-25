// node_modules/.bin/esbuild tests/providers.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ProviderStore } from '../src/providers'

function fixture(t: TestContext) {
  const profile = mkdtempSync(join(tmpdir(), 'graphit-providers-'))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const keys = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret' as const,
    encryptString: (value: string) => Buffer.from(value).reverse(),
    decryptString: (buffer: Buffer) => buffer.reverse().toString(),
  }
  return { profile, keys, store: new ProviderStore(profile, keys) }
}

const input = { name: 'Local', baseUrl: 'http://localhost/v1/', model: 'custom' }
const apiKey = 'dummy-provider-secret'

test('provider edits survive restart and never return saved keys to the renderer', t => {
  const { store, profile, keys } = fixture(t)
  const [provider] = store.save({ ...input, apiKey })
  assert.deepEqual(provider, { ...input, baseUrl: 'http://localhost/v1', id: provider.id, hasApiKey: true })
  assert.ok(!readFileSync(join(profile, 'providers.json'), 'utf8').includes(apiKey))
  const reopened = new ProviderStore(profile, keys)
  assert.deepEqual(reopened.list(), [provider])
  reopened.save({ ...provider, name: 'Renamed' })
  assert.equal(reopened.resolve(provider.id).apiKey, apiKey)
  assert.equal(reopened.list()[0].name, 'Renamed')
  assert.throws(() => reopened.save({ ...provider, baseUrl: 'https://other.example/v1' }), /new API key/)
  reopened.save({ ...provider, apiKey: 'new-key' })
  assert.equal(reopened.resolve(provider.id).apiKey, 'new-key')
  reopened.save({ ...provider, apiKey: '' })
  assert.equal(reopened.resolve(provider.id).apiKey, undefined)
  assert.deepEqual(reopened.delete(provider.id), [])
  assert.throws(() => reopened.resolve(provider.id), /unavailable/)
})

test('rejects unsafe endpoints and refuses to store a secret without secure storage', t => {
  const { store, keys } = fixture(t)
  for (const baseUrl of ['file:///local', 'https://secret@example.com', 'https://example.com/?key=abc']) {
    assert.throws(() => store.save({ ...input, baseUrl }), /base URL/)
  }
  keys.isEncryptionAvailable = () => false
  assert.throws(() => store.save({ ...input, apiKey }), /Secure storage/)
  assert.deepEqual(store.list(), [])
  assert.equal(store.save(input)[0].hasApiKey, false)
})

test('provider names identify a single endpoint in the selector', t => {
  const { store } = fixture(t)
  const [first] = store.save(input)
  store.save({ ...first, model: 'other' })
  const second = { ...input, name: ' LOCAL ', baseUrl: 'https://other.example/v1' }
  assert.throws(() => store.save(second), /already exists/)
  const [, other] = store.save({ ...second, name: 'Remote' })
  assert.throws(() => store.save({ ...other, name: 'Local' }), /already exists/)
  assert.deepEqual(store.list().map(row => row.name), ['Local', 'Remote'])
})
