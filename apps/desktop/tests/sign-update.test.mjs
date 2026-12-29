import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { signInstaller } from '../scripts/sign-update.mjs'
import { verifyUpdateNotes } from '../src/update-signature.mjs'

const script = fileURLToPath(new URL('../scripts/sign-update.mjs', import.meta.url))
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'graphit signature '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const installer = join(dir, 'Graphit-Setup-' + version + '.exe')
  const notes = join(dir, 'Graphit-GitHub-Update-' + version + '.md')
  const envFile = join(dir, 'fixture.env')
  const pair = generateKeyPairSync('ed25519')
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' })
  const encoded = pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
  writeFileSync(installer, 'synthetic Graphit installer')
  writeFileSync(envFile, '# test key\nGRAPHIT_UPDATE_PRIVATE_KEY="' + encoded + '"\n')
  return { installer, notes, envFile, publicKey, privateKey: pair.privateKey, encoded }
}

test('signing writes a hidden release note bound to the version, installer name, size and digest', async t => {
  const { installer, notes, envFile, publicKey } = fixture(t)
  assert.equal(await signInstaller(installer, envFile, publicKey), notes)
  assert.ok(!existsSync(installer + '.sig'))
  const body = readFileSync(notes, 'utf8')
  const [, json] = body.match(/^<!-- graphit-update:(.+) -->\n$/)
  const { payload, signature } = JSON.parse(json)
  const manifest = Buffer.from(payload, 'base64')
  const name = basename(installer)
  const bytes = readFileSync(installer)
  const size = bytes.length
  const digest = createHash('sha256').update(bytes).digest('hex')
  assert.deepEqual(JSON.parse(manifest), { schema: 1, version, files: [{ name, size, sha256: digest }] })
  assert.ok(verify(null, manifest, publicKey, Buffer.from(signature, 'base64')))
  const valid = (...args) => verifyUpdateNotes('Changes\r\n\r\n' + body + '\nMore notes', ...args, publicKey)
  assert.ok(valid(version, name, size, digest))
  assert.ok(!valid(version + '0', name, size, digest))
  assert.ok(!valid(version, 'Graphit-Setup-' + version + '0.exe', size, digest))
  assert.ok(!valid(version, name, size + 1, digest))
  assert.ok(!valid(version, name, size, '0'.repeat(64)))
  assert.ok(!verifyUpdateNotes(body, version, name, size, digest, generateKeyPairSync('ed25519').publicKey))
})

test('release notes reject missing, ambiguous, malformed or tampered metadata', async t => {
  const { installer, notes, envFile, publicKey, privateKey } = fixture(t)
  await signInstaller(installer, envFile, publicKey)
  const body = readFileSync(notes, 'utf8')
  const bytes = readFileSync(installer)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const valid = note => verifyUpdateNotes(note, version, basename(installer), bytes.length, digest, publicKey)
  const { payload, signature } = JSON.parse(body.match(/^<!-- graphit-update:(.+) -->/)[1])
  const manifest = JSON.parse(Buffer.from(payload, 'base64'))
  const signedNote = data => {
    const raw = Buffer.from(JSON.stringify(data))
    const envelope = { payload: raw.toString('base64'), signature: sign(null, raw, privateKey).toString('base64') }
    return '<!-- graphit-update:' + JSON.stringify(envelope) + ' -->'
  }
  assert.ok(valid(signedNote(manifest)))
  for (const invalid of [
    null, '', 'Release notes', body + body, body + '<!-- graphit-update:broken -->',
    body.replace('<!-- ', '<!--'), body + '<!--graphit-update :broken -->',
    body.replace(' -->', ''), body.replace(payload, payload + '='), body.replace(signature, signature + '='),
    body.replace(signature, Buffer.alloc(64).toString('base64')), body.replace('{', '{"payload":"",'),
    signedNote({ ...manifest, schema: 2 }), signedNote({ ...manifest, files: [...manifest.files, ...manifest.files] }),
  ]) assert.equal(valid(invalid), false)
})

test('the CLI rejects untrusted or malformed keys without disclosing their values', t => {
  const { installer, notes, envFile, encoded } = fixture(t)
  for (const value of [encoded, 'invalid-secret-material']) {
    writeFileSync(envFile, 'GRAPHIT_UPDATE_PRIVATE_KEY=' + value)
    const result = spawnSync(process.execPath, [script, installer, envFile], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /does not match|Could not load/)
    assert.ok(!(result.stdout + result.stderr).includes(value))
    assert.ok(!existsSync(installer + '.sig'))
    assert.ok(!existsSync(notes))
  }
})

test('signing requires explicit absolute paths and the current release filename', async t => {
  const { installer, notes, envFile, publicKey } = fixture(t)
  await assert.rejects(signInstaller(basename(installer), envFile, publicKey), /absolute paths/)
  await assert.rejects(signInstaller(installer, basename(envFile), publicKey), /absolute paths/)
  const wrongVersion = installer.replace(version + '.exe', version + '0.exe')
  writeFileSync(wrongVersion, 'unrelated release')
  await assert.rejects(signInstaller(wrongVersion, envFile, publicKey), /package versions/)
  assert.ok(!existsSync(wrongVersion + '.sig'))
  assert.ok(!existsSync(notes))
})
