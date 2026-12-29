// node_modules/.bin/esbuild tests/project-pins.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { canPinField, copiesSensitiveValue, looksSensitive, pinsFor } from '../src/project-pins'
import { seedExample } from './example.mjs'

function setup(t: TestContext) {
  const profile = mkdtempSync(join(tmpdir(), 'graphit-pins-'))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  seedExample(profile, profile)
  const open = () => new LibraryStore(profile)
  const store = open()
  const { id: canvasId, projectId } = store.canvas(store.data.activeId)
  const other = join(profile, 'other')
  mkdirSync(other)
  return { profile, store, open, projectId, source: { canvasId, nodeId: 'files' }, other, path: join(profile, 'library.json') }
}

const draft = { kind: 'decision', scope: 'project', text: 'Use the local cache.' }

test('only reviewed text and source IDs survive reopening, revision and retirement', t => {
  const { store, projectId, source, open, path } = setup(t)
  store.checkpoint(source.canvasId, { nodeId: source.nodeId, status: 'completed',
    output: draft.text + ' Consider syncing later.' })
  assert.deepEqual(pinsFor(open().project(projectId)), [])
  const [pin] = store.createPin(projectId, source, draft)
  assert.deepEqual(pin, { id: pin.id, revision: 1, source, ...draft })
  assert.doesNotMatch(readFileSync(path, 'utf8'), /syncing later/)
  const second = open()
  assert.deepEqual(pinsFor(second.project(projectId)), [pin])
  const revision = { kind: 'constraint', scope: 'node', text: 'Keep the cache offline.' }
  const [edited] = second.changePin(projectId, pin.id, pin.revision, revision)
  assert.deepEqual(edited, { ...pin, ...revision, revision: 2 })
  assert.throws(() => second.changePin(projectId, pin.id, pin.revision, null))
  assert.doesNotMatch(readFileSync(path, 'utf8'), /Use the local cache/)
  const third = open()
  assert.deepEqual(pinsFor(third.project(projectId)), [])
  assert.deepEqual(pinsFor(third.project(projectId), source.canvasId, source.nodeId), [edited])
  third.changePin(projectId, pin.id, edited.revision, null)
  const fourth = open()
  assert.deepEqual(fourth.project(projectId).pins, [{ ...edited, revision: 3, retired: true }])
  assert.deepEqual(pinsFor(fourth.project(projectId), source.canvasId, source.nodeId), [])
  assert.throws(() => fourth.changePin(projectId, pin.id, 3, draft))
})

test('canvas, node and previously saved Quick Chat pins stay within their project and scope', t => {
  const { store, projectId, source, other, open, path } = setup(t)
  const sibling = store.newCanvas(projectId)
  const foreign = store.openProject(other).project
  const choice = { ...source, attemptId: 'attempt', requestId: 1, fieldIndex: 0 }
  store.usage(source.canvasId, { nodeId: source.nodeId, attemptId: choice.attemptId, status: 'running' })
  const [nodePin, canvasPin] = store.createPins(projectId, [
    { source: choice, draft: { ...draft, scope: 'node' } },
    { source: { ...choice, fieldIndex: 1 }, draft: { kind: 'reference', scope: 'canvas', text: 'See docs/cache.md' } },
  ])
  assert.throws(() => store.createPin(foreign.id, source, draft))
  assert.throws(() => store.createPin(projectId, { ...source, canvasId: sibling.id }, draft))
  const chat = { chatId: 'chat', turn: 1, attemptId: 'reply' }
  // @ts-expect-error A Quick Chat source cannot create a node-scoped pin.
  assert.throws(() => store.createPin(projectId, chat, { ...draft, scope: 'node' }))
  const projectPin = { ...draft, id: 'legacy', revision: 1, source: chat, kind: 'objective' }
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.projects[0].pins.push(projectPin)
  writeFileSync(path, JSON.stringify(manifest))
  const reopened = open()
  const project = reopened.project(projectId)
  assert.throws(() => reopened.changePin(foreign.id, projectPin.id, projectPin.revision, null))
  assert.throws(() => reopened.changePin(projectId, projectPin.id, projectPin.revision, { ...draft, scope: 'canvas' }))
  assert.deepEqual(nodePin.source, choice)
  assert.deepEqual(pinsFor(project)[0].source, chat)
  assert.deepEqual(pinsFor(project), [projectPin])
  assert.deepEqual(pinsFor(project, sibling.id, source.nodeId), [projectPin])
  assert.deepEqual(pinsFor(project, source.canvasId, 'docs'), [canvasPin, projectPin])
  assert.deepEqual(pinsFor(project, source.canvasId, source.nodeId), [nodePin, canvasPin, projectPin])
  assert.deepEqual(pinsFor(reopened.project(foreign.id)), [])
})

test('source history survives node removal without allowing new pins from the removed node', t => {
  const { store, projectId, source, open } = setup(t)
  const { canvasId } = source
  const nodeId = '更新 設定'
  store.edit(canvasId, { title: '', edges: [], nodes: [{ id: nodeId, x: 0, y: 0, title: '', instruction: '' }] })
  const origin = { canvasId, nodeId, attemptId: 'run' }
  store.usage(canvasId, { nodeId, attemptId: origin.attemptId, status: 'completed' })
  const [pin] = store.createPin(projectId, origin, draft)
  store.edit(canvasId, { title: '', edges: [], nodes: [] })
  const restored = open()
  assert.deepEqual(pinsFor(restored.project(projectId)), [pin])
  assert.throws(() => restored.createPin(projectId, origin, draft))
  restored.changePin(projectId, pin.id, pin.revision, null)
  assert.deepEqual(pinsFor(open().project(projectId)), [])
})

test('saved pins survive an unavailable source while new pins still require a valid source', t => {
  const { profile, store, projectId, source, open } = setup(t)
  const sibling = store.newCanvas(projectId)
  const origin = { ...source, attemptId: 'run' }
  store.usage(source.canvasId, { nodeId: source.nodeId, attemptId: origin.attemptId, status: 'completed' })
  const [pin] = store.createPin(projectId, origin, draft)
  const path = join(profile, 'canvases', source.canvasId, 'canvas.json')
  const original = readFileSync(path, 'utf8')
  writeFileSync(path, '{')

  const restored = open()
  assert.deepEqual(pinsFor(restored.project(projectId)), [pin])
  assert.throws(() => restored.createPin(projectId, origin, draft))
  const healthy = { canvasId: sibling.id, nodeId: sibling.graph.nodes[0].id }
  assert.throws(() => restored.createPin(projectId, { ...healthy, attemptId: origin.attemptId }, draft))
  const [, added] = restored.createPin(projectId, healthy, { ...draft, text: 'Do not sync.' })
  assert.deepEqual(pinsFor(open().project(projectId)), [pin, added])
  assert.equal(readFileSync(path, 'utf8'), '{')

  writeFileSync(path, original)
  const repaired = open()
  assert.deepEqual(repaired.canvas(source.canvasId), JSON.parse(original))
  assert.deepEqual(pinsFor(repaired.project(projectId)), [pin, added])
})

test('an unavailable source cannot excuse malformed pins or sources absent from the index', t => {
  const { profile, store, projectId, source, open, path } = setup(t)
  const [pin] = store.createPin(projectId, source, draft)
  writeFileSync(join(profile, 'canvases', source.canvasId, 'canvas.json'), '{')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  for (const change of [{ revision: 0 }, { source: { ...source, canvasId: 'unknown' } }]) {
    const broken = structuredClone(manifest)
    broken.projects[0].pins = [{ ...pin, ...change }]
    writeFileSync(path, JSON.stringify(broken))
    const recovered = open()
    assert.deepEqual(recovered.project(projectId).pins, [pin])
    assert.throws(() => recovered.canvas(source.canvasId), /unavailable/i)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).projects, manifest.projects)
    assert.equal(readFileSync(join(profile, 'canvases', source.canvasId, 'canvas.json'), 'utf8'), '{')
  }
})

test('invalid drafts, forged metadata and failed writes leave all pins unchanged', t => {
  const { store, projectId, source, open, path } = setup(t)
  const [pin] = store.createPin(projectId, source, draft)
  const chat = { chatId: 'chat', turn: 1, attemptId: 'reply' }
  for (const invalid of [
    {}, { ...draft, text: ' ' }, { ...draft, text: 'password: private' }, { ...draft, kind: 'suggestion' },
    { ...draft, scope: 'global' }, { ...draft, source }, { ...draft, writeScope: ['.'] },
  ]) {
    assert.throws(() => store.createPins(projectId, [{ source, draft }, { source, draft: invalid }]))
    assert.throws(() => store.changePin(projectId, pin.id, pin.revision, invalid))
  }
  for (const invalid of [
    { ...source, requestId: 1 }, { ...source, fieldIndex: 0 }, { ...source, attemptId: 'unknown' },
    { ...source, nodeId: 'missing' }, { ...source, output: 'not reviewed' }, { ...source, chatId: 'chat', turn: 1 },
  ]) assert.throws(() => store.createPin(projectId, invalid, draft))
  for (const invalid of [
    chat, { chatId: 'chat', turn: 0 }, { chatId: 'chat', turn: 1, attemptId: 'run', requestId: 1, fieldIndex: -1 },
  ]) {
    // @ts-expect-error Runtime callers can still submit a Quick Chat result.
    assert.throws(() => store.createPin(projectId, invalid, draft))
  }
  const answer = { ...chat, requestId: 1, fieldIndex: 0 }
  // @ts-expect-error A Quick Chat answer must also invalidate an entire batch.
  assert.throws(() => store.createPins(projectId, [{ source, draft }, { source: answer, draft }]))
  mkdirSync(path + '.tmp')
  assert.throws(() => store.changePin(projectId, pin.id, pin.revision, null))
  assert.deepEqual(pinsFor(store.project(projectId)), [pin])
  assert.deepEqual(pinsFor(open().project(projectId)), [pin])
})

test('recovery rejects invalid pin data, foreign canvases and mismatched attempts', t => {
  const { profile, store, path, open, source, projectId, other } = setup(t)
  const foreign = store.newCanvas(store.openProject(other).project.id)
  store.usage(source.canvasId, { nodeId: source.nodeId, attemptId: 'run', status: 'completed' })
  const [pin] = store.createPin(projectId, { ...source, attemptId: 'run' }, draft)
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  for (const pins of [
    null, {}, [null], [pin, pin], [{ ...pin, revision: 0 }], [{ ...pin, retired: false }],
    [{ ...pin, text: 'ACCESS_TOKEN=private' }], [{ ...pin, transcript: 'not reviewed' }],
    [{ ...pin, source: { chatId: 'chat', turn: 1 }, scope: 'node' }],
    [{ ...pin, source: { ...source, canvasId: foreign.id, nodeId: foreign.graph.nodes[0].id } }],
    [{ ...pin, source: { ...pin.source, nodeId: 'docs' } }], [{ ...pin, source: { ...source, extra: true } }],
  ]) {
    const broken = structuredClone(manifest)
    broken.projects[0].pins = pins
    writeFileSync(path, JSON.stringify(broken))
    assert.deepEqual(open().project(projectId).pins, [pin])
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), manifest)
    assert.deepEqual(JSON.parse(readFileSync(join(profile, 'library.backup.json'), 'utf8')), manifest)
  }
})

test('credentials are excluded even when only their bare value is selected', () => {
  for (const text of [
    'OPENAI_API_KEY=example', 'Bearer token-abc', 'AWS_SECRET_ACCESS_KEY=sample', '--password private',
    '{"clientSecret": "sample"}', 'https://user:private@example.org', 'https://example.org/?token=sample',
    '-----BEGIN RSA PRIVATE KEY-----', 'ghp_fake', 'sk-proj-demo', 'github_pat_demo', 'xoxb-example',
  ]) assert.equal(looksSensitive(text), true, text)
  for (const text of [
    'Use a password manager and rotate API keys.', 'Use bearer authentication for the API.', 'Use a bearer token.',
    'Read npm_config_cache or npm_package_json', 'https://example.org/docs?q=settings',
  ]) assert.equal(looksSensitive(text), false, text)
  const mixed = 'Use the cache.\n{"password": "private value"}\nhttps://user:example@example.org'
  assert.ok(copiesSensitiveValue(mixed, 'private value'))
  assert.ok(copiesSensitiveValue(mixed, 'Save example for later'))
  assert.ok(copiesSensitiveValue('Authorization: Basic ZXhhbXBsZQ==', 'ZXhhbXBsZQ=='))
  assert.ok(copiesSensitiveValue('-----BEGIN PRIVATE KEY-----\nexample\n-----END PRIVATE KEY-----', 'example'))
  assert.ok(!copiesSensitiveValue(mixed, 'Use the cache.'))
  const field = { id: 'color', label: 'Choose a color', type: 'select' as const }
  assert.ok(canPinField(field))
  for (const overrides of [
    { type: 'password' as const }, { id: 'backup_api_key' }, { id: 'accessToken' }, { label: 'Enter passphrase' },
    { label: 'Use https://u:p@example.org?' }, { options: [{ label: 'Default', value: 'ghp_fake' }] },
  ]) assert.ok(!canPinField({ ...field, ...overrides }))
})
