// node_modules/.bin/esbuild tests/providers.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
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

const input = { name: 'Local', baseUrl: 'http://localhost/v1/' }
const apiKey = 'dummy-provider-secret'

test('provider edits survive restart and never return saved keys to the renderer', t => {
  const { store, profile, keys } = fixture(t)
  const [provider] = store.save({ ...input, apiKey })
  assert.deepEqual(provider, { ...input, baseUrl: 'http://localhost/v1', id: provider.id, hasApiKey: true, headerNames: [] })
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
  store.save({ ...first, apiKey })
  const second = { ...input, name: ' LOCAL ', baseUrl: 'https://other.example/v1' }
  assert.throws(() => store.save(second), /already exists/)
  const [, other] = store.save({ ...second, name: 'Remote' })
  assert.throws(() => store.save({ ...other, name: 'Local' }), /already exists/)
  assert.deepEqual(store.list().map(row => row.name), ['Local', 'Remote'])
})

test('legacy provider defaults remain available to saved nodes after editing', t => {
  const { store, profile } = fixture(t)
  const id = 'graphit_615d21cb-918d-4938-aee1-4a5fa7374a22'
  writeFileSync(join(profile, 'providers.json'), JSON.stringify([{ ...input, id, model: 'custom' }]))
  store.save({ ...input, id, name: 'Updated' })
  assert.equal(store.resolve(id).model, 'custom')
})

test('header values stay encrypted and can be preserved, changed or removed', t => {
  const { store, profile, keys } = fixture(t)
  const [provider] = store.save({ ...input, headers: [{ name: 'X-Key', value: apiKey }] })
  assert.deepEqual(provider.headerNames, ['X-Key'])
  assert.ok(!JSON.stringify(provider).includes(apiKey))
  assert.ok(!readFileSync(join(profile, 'providers.json'), 'utf8').includes(apiKey))
  const reopened = new ProviderStore(profile, keys)
  reopened.save({ ...provider, name: 'Updated' })
  assert.deepEqual(reopened.resolve(provider.id).headers, { 'X-Key': apiKey })
  reopened.save({ ...provider, headers: [{ name: 'x-key' }] })
  assert.deepEqual(reopened.resolve(provider.id).headers, { 'x-key': apiKey })
  assert.throws(() => reopened.save({ ...provider, baseUrl: 'https://other.example/v1' }), /saved headers/)
  reopened.save({ ...provider, headers: [{ name: 'X-Key', value: 'new-value' }] })
  assert.deepEqual(reopened.resolve(provider.id).headers, { 'X-Key': 'new-value' })
  reopened.save({ ...provider, headers: [] })
  assert.deepEqual(reopened.list()[0].headerNames, [])
  assert.equal(reopened.resolve(provider.id).headers, undefined)
})

test('rejects conflicting, invalid or unprotected headers before saving', t => {
  const { store, keys } = fixture(t)
  for (const headers of [
    [{ name: 'x-key', value: apiKey }, { name: 'X-Key', value: 'second' }],
    [{ name: 'Host', value: 'example.com' }],
    [{ name: 'Bad Name', value: apiKey }],
    [{ name: 'X-Key', value: 'key\r\nOther: value' }],
    [{ name: 'X-Key' }],
    [{ name: 'authorization', value: 'Token custom' }],
  ]) assert.throws(() => store.save({ ...input, headers, apiKey }))
  keys.isEncryptionAvailable = () => false
  assert.throws(() => store.save({ ...input, headers: [{ name: 'X-Key', value: apiKey }] }), /Secure storage/)
  assert.deepEqual(store.list(), [])
})

test('discovers provider models using custom and Bearer credentials without following redirects', async t => {
  const { store } = fixture(t)
  const requests: unknown[] = []
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization, req.headers['x-key']])
    if (req.url === '/redirect/models') return res.writeHead(302, { Location: '/v1/models' }).end()
    if (req.url === '/error/models') return res.writeHead(401).end(apiKey)
    res.end(JSON.stringify({ data: [{ id: 'a', extra: apiKey }, { id: 'b' }, { id: 'a' }, {}] }))
  })
  t.after(() => { server.close() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:' + address.port
  const [provider] = store.save({ ...input, baseUrl: origin + '/v1/', headers: [{ name: 'X-Key', value: apiKey }] })
  const catalog = await store.listModels(provider.id)
  assert.deepEqual(catalog.models.map(item => item.model), ['a', 'b'])
  assert.ok(!JSON.stringify(catalog).includes(apiKey))
  store.save({ ...provider, apiKey })
  await store.listModels(provider.id)
  store.save({ ...provider, apiKey: '', headers: [{ name: 'Authorization', value: 'Token custom' }] })
  await store.listModels(provider.id)
  assert.deepEqual(requests, [
    ['GET', '/v1/models', undefined, apiKey],
    ['GET', '/v1/models', 'Bearer ' + apiKey, apiKey],
    ['GET', '/v1/models', 'Token custom', undefined],
  ])
  store.save({ ...provider, baseUrl: origin + '/redirect' })
  await assert.rejects(store.listModels(provider.id), /Could not reach/)
  store.save({ ...provider, baseUrl: origin + '/error' })
  await assert.rejects(store.listModels(provider.id), { message: 'Could not list models (HTTP 401).' })
})
