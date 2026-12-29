// node_modules/.bin/esbuild tests/github-updates.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createGitHubUpdates } from '../src/github-updates'

const endpoint = '/repos/weedeej/graphit/releases'
const api = 'https://api.github.com' + endpoint
const cdn = 'https://release-assets.githubusercontent.com/fixture'
const version = '0.1.10'
const name = 'Graphit-Setup-' + version + '.exe'
const bytes = Buffer.from('fixture installer')
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const keys = generateKeyPairSync('ed25519')
const file = { name, size: bytes.length, sha256: digest(bytes) }
const manifest = { schema: 1, version, files: [file] }

function signedNotes(data = manifest, key = keys.privateKey) {
  const payload = Buffer.from(JSON.stringify(data))
  const envelope = {
    payload: payload.toString('base64'),
    signature: sign(null, payload, key).toString('base64'),
  }
  return '<!-- graphit-update:' + JSON.stringify(envelope) + ' -->'
}

function asset(filename: string, id: number, data: Buffer) {
  return {
    id, name: filename, size: data.length, digest: 'sha256:' + digest(data), state: 'uploaded',
    url: api + '/assets/' + id, browser_download_url: 'https://github.com/weedeej/graphit/releases/download/v' + version + '/' + filename,
  }
}

function fixture(t: TestContext, currentVersion = '0.1.9') {
  const root = mkdtempSync(join(tmpdir(), 'graphit-updates-'))
  t.after(() => {
    assert.equal(dirname(root), tmpdir())
    rmSync(root, { recursive: true, force: true })
  })
  const cacheDir = join(root, 'updates')
  const release = {
    tag_name: 'v' + version, draft: false, prerelease: false,
    body: 'Release notes\r\n\r\n' + signedNotes() + '\r\n',
    assets: [asset(name, 1, bytes)],
  }
  const requests: string[] = []
  const deps = {
    publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    fetch: async (url: string | URL | Request, init?: RequestInit) => {
      requests.push(String(url))
      if (url === api + '/latest') return Response.json(release)
      if (url === api + '/assets/1') return Response.redirect(cdn, 302)
      if (url === cdn) return new Response(bytes)
      throw new Error('Unexpected URL')
    },
    gh: async function* (path: string, accept: string): AsyncGenerator<Uint8Array> {
      throw new Error('Unavailable private fixture')
    },
  }
  const updates = createGitHubUpdates({ currentVersion, cacheDir }, deps)
  return { root, cacheDir, release, requests, deps, updates }
}

test('the signed manifest must match the release version and exact installer name, length and digest', async t => {
  const { release, updates, requests } = fixture(t)
  for (const data of [
    { ...manifest, version: '0.1.8' },
    { ...manifest, files: [{ ...file, name: 'Graphit-Setup.exe' }] },
    { ...manifest, files: [{ ...file, size: bytes.length + 1 }] },
    { ...manifest, files: [{ ...file, sha256: digest(Buffer.from('replacement')) }] },
  ]) {
    release.body = signedNotes(data)
    await assert.rejects(updates.check(), { code: 'verification' })
  }
  assert.ok(requests.every(url => url === api + '/latest'))
})

test('a check compares versions numerically and downloads no assets until explicitly requested', async t => {
  const { cacheDir, updates, requests } = fixture(t)
  await assert.rejects(updates.download(version), { code: 'changed' })
  assert.deepEqual(await updates.check(), { currentVersion: '0.1.9', availableVersion: version })
  assert.deepEqual(requests, [api + '/latest'])
  assert.equal(existsSync(cacheDir), false)
  const path = await updates.download(version)
  assert.equal(path, join(cacheDir, name))
  assert.deepEqual(readFileSync(path), bytes)
  assert.deepEqual(readdirSync(cacheDir), [name])
  assert.ok(requests.includes(cdn))
})

test('equal or older releases with only legacy downloads never offer a downgrade', async t => {
  for (const currentVersion of [version, '0.2.0', '1.0.0']) {
    const { cacheDir, release, updates } = fixture(t, currentVersion)
    Reflect.deleteProperty(release, 'body')
    release.assets = []
    mkdirSync(cacheDir)
    writeFileSync(join(cacheDir, name), bytes)
    assert.deepEqual(await updates.check(), { currentVersion })
    assert.deepEqual(readdirSync(cacheDir), [])
    await assert.rejects(updates.download(version), { code: 'changed' })
  }
})

test('drafts, prereleases, noncanonical tags and missing or untrusted assets are rejected', async t => {
  const { release, updates, requests } = fixture(t)
  const valid = structuredClone(release)
  const [exe] = valid.assets
  for (const bad of [
    { draft: true }, { prerelease: true }, { tag_name: '0.1.10' }, { tag_name: 'v0.1.10-beta' },
    { tag_name: 'v0.1.010' }, { tag_name: 'v0.1.10/../../test' },
    { assets: [] }, { assets: [exe, exe] }, { assets: [{ ...exe, size: 0 }] },
    ...[
      { digest: '' }, { state: 'starter' }, { size: 2 ** 31 }, { name: 'Graphit-Setup.exe' },
      { url: 'https://api.github.com/repos/other/other/releases/assets/1' },
      { browser_download_url: 'https://example.invalid/' + name },
    ].map(fields => ({ assets: [{ ...exe, ...fields }] })),
  ]) {
    Object.assign(release, valid, bad)
    await assert.rejects(updates.check(), { code: 'invalid' })
  }
  assert.ok(requests.every(url => url === api + '/latest'))
})

test('a stale offer, a different version request or a replaced asset cannot start a download', async t => {
  const { release, requests, updates } = fixture(t)
  await updates.check()
  await assert.rejects(updates.download('../wrong'), { code: 'changed' })
  const sha256 = digest(Buffer.from('replacement'))
  release.assets[0].digest = 'sha256:' + sha256
  release.body = signedNotes({ ...manifest, files: [{ ...file, sha256 }] })
  await assert.rejects(updates.download(version), { code: 'changed' })
  await updates.check()
  release.assets = []
  release.tag_name = 'v0.1.9'
  await assert.rejects(updates.download(version), { code: 'changed' })
  assert.ok(requests.every(url => url === api + '/latest'))
})

test('a missing, duplicate, malformed or forged comment blocks an offer even with a legacy signature', async t => {
  const { cacheDir, release, updates, requests } = fixture(t)
  const legacy = Buffer.from([name, String(bytes.length), digest(bytes), ''].join('\n'))
  release.assets.push(asset(name + '.sig', 2, sign(null, legacy, keys.privateKey)))
  for (const body of [
    undefined, null, '', 'Release notes', signedNotes() + '\n' + signedNotes(),
    '<!-- graphit-update:{ -->', signedNotes().replace(' -->', ''),
    signedNotes(manifest, generateKeyPairSync('ed25519').privateKey),
  ]) {
    Object.assign(release, { body })
    await assert.rejects(updates.check(), { code: 'verification' })
    await assert.rejects(updates.download(version), { code: 'changed' })
  }
  assert.equal(existsSync(cacheDir), false)
  assert.ok(requests.every(url => url === api + '/latest'))
})

test('staging rejects altered, truncated or oversized content and removes partial files', async t => {
  const { cacheDir, deps, updates } = fixture(t)
  const request = deps.fetch
  for (const corrupt of [Buffer.alloc(bytes.length), bytes.subarray(1), Buffer.concat([bytes, bytes])]) {
    deps.fetch = async url => url === cdn ? new Response(new Uint8Array(corrupt)) : request(url)
    await updates.check()
    await assert.rejects(updates.download(version), { code: 'verification' })
    assert.deepEqual(readdirSync(cacheDir), [])
  }
})

test('verification uses the staged bytes even when the network payload is intact', async t => {
  const { cacheDir, release, deps, updates } = fixture(t)
  deps.fetch = async () => new Response(null, { status: 404 })
  deps.gh = async function* (path) {
    if (path === endpoint + '/latest') yield Buffer.from(JSON.stringify(release))
    else if (path === endpoint + '/assets/1') {
      yield bytes
      writeFileSync(join(cacheDir, name + '.part'), Buffer.alloc(bytes.length))
    } else throw new Error('Unexpected GitHub CLI request')
  }
  await updates.check()
  await assert.rejects(updates.download(version), { code: 'verification' })
  assert.deepEqual(readdirSync(cacheDir), [])
})

test('a forged replacement comment blocks download and reuse of an already cached installer', async t => {
  const { release, requests, updates, cacheDir } = fixture(t)
  await updates.check()
  release.body = signedNotes(manifest, generateKeyPairSync('ed25519').privateKey)
  await assert.rejects(updates.download(version), { code: 'verification' })
  mkdirSync(cacheDir)
  writeFileSync(join(cacheDir, name), bytes)
  await assert.rejects(updates.download(version), { code: 'verification' })
  assert.ok(requests.every(url => url === api + '/latest'))
})

test('redirects require the HTTPS release asset host and no credentials', async t => {
  const { cacheDir, requests, deps, updates } = fixture(t)
  const request = deps.fetch
  for (const location of ['https://example.org/installer', 'http://release-assets.githubusercontent.com/blob', 'blob:' + cdn,
    'https://release-assets.githubusercontent.com.example.org/blob', 'https://user@release-assets.githubusercontent.com/blob']) {
    deps.fetch = async url => url === api + '/assets/1' ? Response.redirect(location, 302) : request(url)
    await updates.check()
    await assert.rejects(updates.download(version), { code: 'invalid' })
    assert.ok(!requests.includes(location))
    assert.deepEqual(readdirSync(cacheDir), [])
  }
})

test('a verified installer is reused, but damaged cache entries and stale partials are discarded', async t => {
  const { cacheDir, requests, updates } = fixture(t)
  mkdirSync(cacheDir)
  writeFileSync(join(cacheDir, 'Graphit-Setup-0.1.3.exe'), 'old')
  writeFileSync(join(cacheDir, name + '.part'), 'stale')
  writeFileSync(join(cacheDir, 'notes.txt'), 'mine')
  await updates.check()
  assert.deepEqual(readdirSync(cacheDir), ['notes.txt'])
  const path = await updates.download(version)
  assert.equal(await updates.download(version), path)
  assert.equal(requests.filter(url => url === cdn).length, 1)
  writeFileSync(path, Buffer.alloc(bytes.length))
  assert.equal(await updates.download(version), path)
  assert.deepEqual(readFileSync(path), bytes)
  assert.equal(readFileSync(join(cacheDir, 'notes.txt'), 'utf8'), 'mine')
})

test('cache cleanup refuses to follow a junction into another folder', async t => {
  const { cacheDir, root, updates } = fixture(t)
  const other = join(root, 'other')
  mkdirSync(other)
  const own = join(other, 'Graphit-Setup-0.1.3.exe')
  writeFileSync(own, 'mine')
  symlinkSync(other, cacheDir, 'junction')
  await assert.rejects(updates.check(), { code: 'storage' })
  assert.equal(readFileSync(own, 'utf8'), 'mine')
})

test('private access uses only the fixed GitHub CLI endpoints and accepts streamed fixture bytes', async t => {
  const { release, updates, deps } = fixture(t)
  deps.fetch = async () => new Response(null, { status: 404 })
  deps.gh = async function* (path, accept) {
    if (path === endpoint + '/latest' && accept === 'application/vnd.github+json') {
      yield Buffer.from(JSON.stringify(release))
    } else if (path === endpoint + '/assets/1' && accept === 'application/octet-stream') {
      yield bytes.subarray(0, 3)
      yield bytes.subarray(3)
    } else throw new Error('Unexpected GitHub CLI request')
  }
  assert.equal((await updates.check()).availableVersion, version)
  assert.deepEqual(readFileSync(await updates.download(version)), bytes)
})

test('GitHub and CLI error details stay out of public errors', async t => {
  const { deps, updates } = fixture(t)
  deps.fetch = async () => new Response('private data', { status: 404 })
  await assert.rejects(updates.check(), { name: 'UpdateError', code: 'access', message: /GitHub CLI/ })
  deps.fetch = async () => { throw new Error('private data') }
  await assert.rejects(updates.check(), { name: 'UpdateError', code: 'network', message: /^(?!.*private data).*GitHub/ })
})
