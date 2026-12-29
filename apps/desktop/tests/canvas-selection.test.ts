// node_modules/.bin/esbuild tests/canvas-selection.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { chooseCanvasModel, chooseModel } from '../src/model-preferences'
import { example, seedExample } from './example.mjs'

const choice = { provider: 'local', model: 'canvas', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'standard' } as const

function setup(t: TestContext, graph = example) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-canvas-selection-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const a = join(profile, 'first')
  const b = join(profile, 'second')
  mkdirSync(a)
  mkdirSync(b)
  seedExample(profile, a, graph)
  const open = (available?: ConstructorParameters<typeof LibraryStore>[1]) => new LibraryStore(profile, available)
  return { profile, a, b, open }
}

test('creation snapshots the complete canvas choice independently from Start, node and Chat settings', t => {
  const { open } = setup(t)
  const store = open()
  const { id } = store.data.projects[0]
  const settings = { ...choice, model: 'canvas' }
  const first = store.newCanvas(id, settings)
  settings.model = 'changed after save'
  store.setModelPreference(id, 'quickChat', { model: 'chat' })
  store.setModelPreference(id, 'agentNode', { model: 'agent' })
  const next = store.newCanvas(id)
  assert.deepEqual(next.graph.modelSettings, choice)
  assert.equal(next.graph.nodes[0].modelSettings, undefined)
  assert.equal(next.graph.nodes[0].inheritedModelSettings, undefined)
  store.edit(next.id, { ...next.graph, nodes: [chooseModel(next.graph.nodes[0], { model: 'node' })] })
  const restored = open()
  assert.deepEqual(restored.canvas(first.id).graph.modelSettings, choice)
  assert.deepEqual(restored.newCanvas(id).graph.modelSettings, choice)
  assert.throws(() => restored.newCanvas(id, { provider: 'incomplete' }), /Invalid model/)
  assert.throws(() => restored.edit(first.id, { ...first.graph, modelSettings: { provider: 'incomplete' } }), /Invalid Graphit/)
  assert.deepEqual(open().project(id).modelPreferences?.lastCanvas, choice)
})

test('a different selection on a second canvas leaves the entire imported canvas intact after reopen', t => {
  const legacy = structuredClone(example)
  legacy.nodes[0].modelSettings = { provider: 'original', model: 'pinned' }
  legacy.nodes[1].modelSettings = legacy.nodes[1].inheritedModelSettings = { model: 'legacy copy' }
  const { open } = setup(t, legacy)
  const store = open()
  const first = structuredClone(store.canvas(store.data.activeId))
  assert.deepEqual(first.graph, legacy)
  const second = store.newCanvas(first.projectId)
  store.edit(second.id, chooseCanvasModel(second.graph, choice))
  const restored = open()
  assert.deepEqual(restored.canvas(first.id), first)
  assert.deepEqual(restored.canvas(second.id).graph.modelSettings, choice)
  assert.deepEqual(restored.newCanvas(first.projectId).graph.modelSettings, choice)
})

test('undo and redo preserve explicit choices and snapshots without reviving a stale Start result', t => {
  const { open, profile } = setup(t)
  const store = open()
  const canvas = store.canvas(store.data.activeId)
  const { id, projectId } = canvas
  const before = structuredClone(canvas.graph)
  before.nodes[0].modelSettings = before.nodes[0].inheritedModelSettings = { model: 'legacy copy' }
  before.nodes[1].modelSettings = { model: 'manual' }
  before.nodes[2].modelSettings = {}
  store.edit(id, before)
  store.begin(id, 'run')
  const result = { nodeId: before.nodes[0].id, status: 'completed' as const, output: 'Saved result' }
  store.checkpoint(id, result)
  store.interrupt(id)
  assert.deepEqual(open().canvas(id).progress, [result])
  const run = structuredClone(canvas.run!)
  for (const node of run.nodes) node.status = 'stale'
  const after = chooseCanvasModel(before, choice)
  for (const graph of [after, before, after]) {
    store.edit(id, graph)
    const restored = open()
    assert.deepEqual(restored.canvas(id).graph, graph)
    assert.deepEqual(restored.canvas(id).progress, [])
    assert.deepEqual(restored.canvas(id).run, run)
    assert.deepEqual(restored.project(projectId).modelPreferences?.lastCanvas, graph.modelSettings)
  }
  const versions = join(profile, 'canvases', id, 'versions')
  const snapshots = readdirSync(versions).sort().slice(-3).map(file => JSON.parse(readFileSync(join(versions, file), 'utf8')))
  assert.deepEqual(snapshots, [before, after, before])
  store.edit(id, chooseCanvasModel(after, {}))
  assert.deepEqual(open().newCanvas(projectId).graph.modelSettings, {})
})

test('only an available matching selection follows creation across projects, including the first canvas', async t => {
  const { a, b, open } = setup(t)
  const store = open()
  const first = store.data.projects[0].id
  store.setModelPreference(first, 'lastCanvas', choice)
  const restored = open(async (from, to, settings) => from === a && to === b && settings.provider === choice.provider)
  const { project } = restored.openProject(b)
  const canvas = await restored.newCanvasForProject(project.id)
  assert.deepEqual(canvas.graph.modelSettings, choice)
  const local = { model: 'destination' }
  const older = await restored.newCanvasForProject(project.id, local)
  restored.setModelPreference(first, 'lastCanvas', choice)
  restored.edit(older.id, { ...older.graph, title: 'Renamed', modelSettings: { ...local, effort: undefined } })
  restored.setModelPreference(project.id, 'quickChat', { model: 'chat' })
  assert.deepEqual((await restored.newCanvasForProject(project.id)).graph.modelSettings, choice)
  const reopened = restored.openProject(a).canvas
  assert.ok(reopened)
  assert.equal(reopened.graph.modelSettings, undefined)
  const mismatch = open(async (from, to) => from === b && to === b)
  assert.deepEqual((await mismatch.newCanvasForProject(project.id)).graph.modelSettings, local)
  assert.equal((await mismatch.newCanvasForProject(first)).graph.modelSettings, undefined)
  const offline = open(async () => { throw new Error('Provider unavailable') })
  assert.equal((await offline.newCanvasForProject(project.id)).graph.modelSettings, undefined)
  assert.deepEqual(open().canvas(canvas.id).graph.modelSettings, choice)
})

test('Reset and provider removal prevent reuse, including while creating a new canvas', async t => {
  const { b, open } = setup(t)
  const store = open(async () => true)
  const first = store.data.projects[0].id
  store.setModelPreference(first, 'lastCanvas', choice)
  const { project } = store.openProject(b)
  const canvas = await store.newCanvasForProject(project.id)
  store.edit(canvas.id, chooseCanvasModel(canvas.graph))
  const restored = open(async () => true)
  assert.equal((await restored.newCanvasForProject(canvas.projectId)).graph.modelSettings, undefined)
  assert.deepEqual(restored.project(first).modelPreferences?.lastCanvas, choice)
  restored.setModelPreference(first, 'lastCanvas', choice)
  const pending = restored.newCanvasForProject(canvas.projectId)
  restored.forgetProviderModelPreferences(choice.provider)
  assert.equal((await pending).graph.modelSettings, undefined)
  const reopened = open(async () => true)
  assert.equal((await reopened.newCanvasForProject(canvas.projectId)).graph.modelSettings, undefined)
})

test('proposals use the verified selection without accepting agent-supplied settings or skipping review', async t => {
  const { b, open } = setup(t)
  const store = open(async () => true)
  const first = store.data.projects[0].id
  const { project } = store.openProject(b)
  store.setModelPreference(first, 'lastCanvas', choice)
  const input = { title: 'Proposed', nodes: [{ id: 'task', title: 'Read', instruction: 'Read docs' }], edges: [] }
  await assert.rejects(store.proposeCanvasWithSelection(project.id, { ...input, modelSettings: {} }), /Invalid canvas proposal/)
  const proposal = await store.proposeCanvasWithSelection(project.id, input)
  const followUp = await store.proposeFollowUpWithSelection(project.id, 'Read docs', { source: 'Chat', quote: 'Read this' })
  for (const { id } of [proposal, followUp]) {
    const { graph } = open().canvas(id)
    assert.deepEqual(graph.modelSettings, choice)
    assert.ok(graph.nodes[0].pending)
    assert.throws(() => store.begin(id, 'run'), /Review/)
  }
})

test('a failed preference save rolls back the edit and allows retry without duplicating history', t => {
  const { profile, open } = setup(t)
  const store = open()
  const { id, projectId, graph } = store.canvas(store.data.activeId)
  const next = chooseCanvasModel(graph, choice)
  const blocker = join(profile, 'library.json.tmp')
  mkdirSync(blocker)
  assert.throws(() => store.edit(id, next))
  rmdirSync(blocker)
  assert.deepEqual(store.canvas(id).graph, graph)
  assert.deepEqual(open().canvas(id).graph, graph)
  assert.equal(open().project(projectId).modelPreferences, undefined)
  store.edit(id, next)
  const reopened = open()
  assert.deepEqual(reopened.canvas(id).graph, next)
  assert.deepEqual(reopened.project(projectId).modelPreferences?.lastCanvas, choice)
  assert.equal(readdirSync(join(profile, 'canvases', id, 'versions')).length, 1)
})

test('an invalid last canvas source cannot silently redirect new canvases', t => {
  const { profile, open } = setup(t)
  const store = open()
  const path = join(profile, 'library.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  for (const lastCanvasProjectId of ['missing', store.data.projects[0].id, null]) {
    writeFileSync(path, JSON.stringify({ ...manifest, lastCanvasProjectId }))
    const recovered = open()
    assert.equal(recovered.data.lastCanvasProjectId, undefined)
    assert.deepEqual(recovered.data, store.data)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), manifest)
  }
})
