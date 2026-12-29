// node_modules/.bin/esbuild tests/library.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync,
  utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { chooseCanvasModel, chooseModel, resolveModelSettings } from '../src/model-preferences'
import { example, seedExample } from './example.mjs'
import { assertUnavailableCanvas, damageCanvas, readCanvasFiles } from './unavailable-canvas'

function emptyProfile(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-checkpoints-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  return { profile, open: () => new LibraryStore(profile) }
}

function setup(t: TestContext) {
  const { profile, open } = emptyProfile(t)
  const a = join(profile, 'first')
  const b = join(profile, 'second')
  mkdirSync(a)
  mkdirSync(b)
  seedExample(profile, a)
  return { profile, a, b, open }
}

test('a new library stays empty on restart and can save preferences before adding a project', t => {
  const profile = join(emptyProfile(t).profile, 'new')
  const empty = { projects: [], canvases: [], tabs: [], activeId: '' }
  assert.deepEqual(new LibraryStore(profile).data, empty)
  assert.deepEqual(readdirSync(profile), ['library.json'])
  assert.deepEqual(JSON.parse(readFileSync(join(profile, 'library.json'), 'utf8')), empty)
  const restarted = new LibraryStore(profile)
  assert.deepEqual(restarted.data, empty)
  restarted.setAutoCompleteDays(1)
  assert.deepEqual(new LibraryStore(profile).data, { ...empty, autoCompleteDays: 1 })
})

test('choosing a folder saves one project across restarts and waits for explicit canvas creation', async t => {
  const { profile, open } = emptyProfile(t)
  const folder = join(profile, 'project')
  mkdirSync(folder)
  const store = open()
  const { project, canvas } = store.openProject(folder)
  assert.equal(project.folder, folder)
  assert.equal(canvas, null)
  const empty = { projects: [project], canvases: [], tabs: [], activeId: '' }
  assert.deepEqual(store.openProject(folder), { project, canvas: null })
  assert.deepEqual(store.data, empty)
  const restored = open()
  assert.deepEqual(restored.data, empty)
  assert.deepEqual(restored.openProject(folder), { project, canvas: null })
  assert.deepEqual(restored.data, empty)
  assert.deepEqual(readdirSync(folder), [])
  assert.deepEqual(readdirSync(profile).sort(), ['library.backup.json', 'library.json', 'project'])

  const first = await restored.newCanvasForProject(project.id)
  assert.equal(restored.workspace(first.id), folder)
  assert.deepEqual(open().data, { projects: [project], canvases: [first], tabs: [first.id], activeId: first.id })
})

test('choosing an empty project leaves other canvases, tabs and the active selection intact', t => {
  const { open, b } = setup(t)
  const store = open()
  store.newCanvas(store.data.projects[0].id)
  const before = structuredClone(store.data)
  const { project, canvas } = store.openProject(b)
  assert.equal(canvas, null)
  const expected = { ...before, projects: [...before.projects, project] }
  assert.deepEqual(store.data, expected)
  const restored = open()
  assert.deepEqual(restored.openProject(b), { project, canvas: null })
  assert.deepEqual(restored.data, expected)
})

test('unavailable or unauthorized folders leave the saved library unchanged', t => {
  const { profile, a, b, open } = setup(t)
  const store = open()
  const before = structuredClone(store.data)
  assert.throws(() => store.openProject(join(profile, 'missing')), /Project folder unavailable/)
  assert.throws(() => store.openProject(join(profile, 'library.json')), /Project folder unavailable/)
  for (const folder of [a, b]) assert.throws(() => store.openProject(folder, () => false), /Project unavailable/)
  assert.deepEqual(store.data, before)
  assert.deepEqual(open().data, before)
})

test('a legacy workspace without a saved graph reopens without a canvas or tab', t => {
  const { profile, open } = emptyProfile(t)
  const workspace = join(profile, 'project')
  mkdirSync(workspace)
  const path = join(profile, 'workspace.json')
  const original = JSON.stringify({ workspace })
  writeFileSync(path, original)
  const { data } = open()
  assert.deepEqual(data.projects.map(p => p.folder), [workspace])
  assert.deepEqual(data, { projects: data.projects, canvases: [], tabs: [], activeId: '' })
  assert.deepEqual(open().data, data)
  assert.equal(readFileSync(path, 'utf8'), original)
})

test('an empty canvases directory still permits a one-time legacy import', t => {
  const { profile, a, open } = setup(t)
  mkdirSync(join(profile, 'canvases'))
  const imported = open()
  assert.equal(imported.workspace(imported.data.activeId), a)
  assert.deepEqual(imported.canvas(imported.data.activeId).graph, example)
  assert.deepEqual(open().data, imported.data)
})

test('a legacy graph without a saved workspace reopens in its own empty project folder', t => {
  const { profile, open } = emptyProfile(t)
  const graph = { ...example, title: 'Saved before choosing a project' }
  const path = join(profile, 'graph.json')
  writeFileSync(path, JSON.stringify(graph))
  const store = open()
  const { activeId } = store.data
  const folder = store.workspace(activeId)
  assert.notEqual(folder, profile)
  assert.deepEqual(readdirSync(folder), [])
  assert.deepEqual(store.data.tabs, [activeId])
  assert.deepEqual(store.canvas(activeId).graph, graph)
  assert.deepEqual(open().data, store.data)
  assert.equal(readFileSync(path, 'utf8'), JSON.stringify(graph))
})

test('model preferences persist by project and scope, including explicit Default and Reset', t => {
  const { b, open } = setup(t)
  const store = open()
  const first = store.data.projects[0].id
  const second = store.openProject(b).project.id
  const canvas = { model: 'canvas', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'standard' }
  const agent = { provider: 'local', model: 'agent' }
  assert.equal(store.project(first).modelPreferences, undefined)
  store.setModelPreference(first, 'lastCanvas', canvas)
  store.setModelPreference(first, 'agentNode', agent)
  const saved = store.setModelPreference(first, 'quickChat', {})
  assert.deepEqual(saved, { lastCanvas: canvas, agentNode: agent, quickChat: {} })
  saved.lastCanvas!.model = 'edited result'
  agent.model = 'edited input'
  store.setModelPreference(second, 'agentNode', { model: 'second' })
  const expected = { lastCanvas: canvas, agentNode: { provider: 'local', model: 'agent' }, quickChat: {} }
  assert.deepEqual(store.project(first).modelPreferences, expected)
  const restored = open()
  assert.deepEqual(restored.data.projects.map(project => project.modelPreferences), [expected, { agentNode: { model: 'second' } }])
  assert.deepEqual(restored.setModelPreference(first, 'agentNode'), { lastCanvas: canvas, quickChat: {} })
  assert.deepEqual(open().project(first).modelPreferences, { lastCanvas: canvas, quickChat: {} })
})

test('model preferences ignore unfinished provider choices and reject invalid or sensitive input', t => {
  const { open } = setup(t)
  const store = open()
  const { id } = store.data.projects[0]
  const expected = store.setModelPreference(id, 'quickChat', { model: 'saved' })
  assert.deepEqual(store.setModelPreference(id, 'quickChat', { provider: 'pending' }), expected)
  assert.throws(() => store.setModelPreference('missing', 'quickChat', {}))
  assert.throws(() => store.setModelPreference(id, 'unknown', {}))
  for (const settings of [null, { model: ' ' }, { model: 'custom', apiKey: 'private' }, { headers: [] }]) {
    assert.throws(() => store.setModelPreference(id, 'quickChat', settings))
  }
  assert.deepEqual(store.project(id).modelPreferences, expected)
  assert.deepEqual(open().project(id).modelPreferences, expected)
})

test('malformed saved model settings are replaced from the validated backup', t => {
  const { profile, open } = setup(t)
  const store = open()
  const project = store.data.projects[0]
  const preferences = store.setModelPreference(project.id, 'quickChat', { model: 'saved' })
  const path = join(profile, 'library.json')
  const library = JSON.parse(readFileSync(path, 'utf8'))
  for (const invalid of [null, [], { other: {} }, { quickChat: { provider: 'pending' } }, { agentNode: { apiKey: 'private' } }]) {
    const broken = structuredClone(library)
    broken.projects[0].modelPreferences = invalid
    writeFileSync(path, JSON.stringify(broken))
    assert.deepEqual(open().project(project.id).modelPreferences, preferences)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), library)
    assert.deepEqual(JSON.parse(readFileSync(join(profile, 'library.backup.json'), 'utf8')), library)
  }
})

test('removing a provider clears matching model preferences across projects and preserves saved canvases', t => {
  const { b, open } = setup(t)
  const store = open()
  const first = store.data.projects[0].id
  const second = store.openProject(b).project.id
  const removed = { provider: 'removed', model: 'custom' }
  const kept = { provider: 'other', model: 'custom' }
  store.newCanvas(first, removed)
  const canvases = structuredClone(store.data.canvases)
  store.setModelPreference(first, 'lastCanvas', removed)
  store.setModelPreference(first, 'agentNode', kept)
  store.setModelPreference(first, 'quickChat', {})
  store.setModelPreference(second, 'quickChat', removed)
  store.forgetProviderModelPreferences(removed.provider)
  const restored = open()
  assert.deepEqual(restored.project(first).modelPreferences, { agentNode: kept, quickChat: {} })
  assert.equal(restored.project(second).modelPreferences, undefined)
  assert.deepEqual(restored.data.canvases, canvases)
})

test('migration leaves legacy files and snapshots intact and versions each canvas separately', t => {
  const { profile, open } = emptyProfile(t)
  const b = join(profile, 'second')
  mkdirSync(b)
  const legacy = { ...example, title: 'Previously saved' }
  writeFileSync(join(profile, 'graph.json'), JSON.stringify(legacy))
  writeFileSync(join(profile, 'workspace.json'), JSON.stringify({ workspace: b }))
  mkdirSync(join(profile, 'versions'))
  writeFileSync(join(profile, 'versions', 'original.json'), JSON.stringify(example))
  const store = open()
  const old = store.canvas(store.data.activeId)
  assert.equal(store.workspace(old.id), b)
  assert.deepEqual(old.graph, legacy)
  const extra = store.newCanvas(old.projectId)
  const blank = extra.graph
  assert.equal(blank.startId, blank.nodes[0].id)
  store.edit(old.id, { ...legacy, title: 'Updated' })
  store.edit(extra.id, { ...blank, title: 'Second canvas' })
  for (const [id, graph] of [[old.id, legacy], [extra.id, blank]] as const) {
    const snapshots = join(profile, 'canvases', id, 'versions')
    assert.deepEqual(readdirSync(snapshots).map(name =>
      JSON.parse(readFileSync(join(snapshots, name), 'utf8'))), [graph])
  }
  assert.equal(readFileSync(join(profile, 'graph.json'), 'utf8'), JSON.stringify(legacy))
  assert.equal(readFileSync(join(profile, 'versions', 'original.json'), 'utf8'), JSON.stringify(example))
  const restored = open()
  assert.equal(restored.canvas(old.id).graph.title, 'Updated')
  assert.equal(restored.canvas(extra.id).graph.title, 'Second canvas')
})

test('legacy write scopes are discarded on import and resume without losing settings or completed work', t => {
  const { profile, open } = emptyProfile(t)
  const graph = structuredClone(example)
  graph.nodes[0].modelSettings = { model: 'selected' }
  graph.nodes[1].context = { excludeEvidence: true }
  const legacy = structuredClone(graph)
  Object.assign(legacy.nodes[0], { writeScope: [] })
  Object.assign(legacy.nodes[1], { writeScope: ['docs', 'notes.md'] })
  writeFileSync(join(profile, 'graph.json'), JSON.stringify(legacy))
  const store = open()
  const id = store.data.activeId
  assert.deepEqual(store.canvas(id).graph, graph)

  store.begin(id, 'run')
  const result = { nodeId: 'files', status: 'completed' as const, output: 'Found the guide.' }
  store.checkpoint(id, result)
  store.interrupt(id)
  const path = join(profile, 'canvases', id, 'canvas.json')
  const saved = JSON.parse(readFileSync(path, 'utf8'))
  saved.graph = legacy
  saved.run.graph.nodes[0].writeScope = ['other.md']
  writeFileSync(path, JSON.stringify(saved))

  const restored = open()
  assert.deepEqual(restored.canvas(id).graph, graph)
  assert.deepEqual(restored.canvas(id).run?.graph, graph)
  assert.deepEqual(restored.begin(id, 'resume'), [result])
  const resumed = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(resumed.graph, graph)
  assert.deepEqual(resumed.run.graph, graph)
})

test('open tabs survive restart and closed canvases keep their project and run folders', t => {
  const { open, a, b } = setup(t)
  const store = open()
  const first = store.canvas(store.data.activeId)
  const second = store.newCanvas(first.projectId)
  const other = store.newCanvas(store.openProject(b).project.id)
  store.setTabs([other.id, second.id], second.id)
  assert.throws(() => store.setTabs([first.id], other.id))
  const restored = open()
  assert.deepEqual(restored.data.tabs, [other.id, second.id])
  assert.equal(restored.data.activeId, second.id)
  assert.equal(restored.workspace(first.id), a)
  assert.equal(restored.workspace(other.id), b)
  assert.equal(restored.openProject(a).canvas?.id, second.id)
  assert.deepEqual(restored.data.tabs, [other.id, second.id])
  assert.equal(restored.data.projects.length, 2)
  restored.setTabs([], '')
  const closed = open()
  assert.deepEqual(closed.data.tabs, [])
  assert.equal(closed.data.canvases.length, 3)
  assert.equal(closed.openProject(b).canvas?.id, other.id)
  assert.deepEqual(closed.data.tabs, [other.id])
  assert.equal(closed.data.activeId, other.id)
  assert.throws(() => closed.workspace('../outside'))
})

test('pinned tabs keep their order across edits, recovery and restart, and unpinning clears their saved IDs', t => {
  const { profile, open } = setup(t)
  const store = open()
  const first = store.canvas(store.data.activeId)
  const second = store.newCanvas(first.projectId)
  const third = store.newCanvas(first.projectId)
  const tabs = [third.id, first.id, second.id]
  const pinned = [third.id, first.id]
  store.setTabs(tabs, second.id, pinned)
  assert.throws(() => store.setTabs(tabs, second.id, ['missing']))
  assert.throws(() => store.setTabs(tabs, second.id, [first.id, first.id]))
  const next = store.newCanvas(first.projectId)
  const index = join(profile, 'library.json')
  const updated = [...tabs, next.id]
  assert.deepEqual(open().data.pinnedTabs, pinned)
  rmSync(index)
  const recovered = open()
  assert.deepEqual(recovered.data.tabs, updated)
  assert.deepEqual(recovered.data.pinnedTabs, pinned)
  assert.equal(recovered.data.activeId, next.id)
  recovered.setTabs(updated, second.id, [])
  assert.equal(open().data.pinnedTabs, undefined)
  for (const name of ['library.json', 'library.backup.json']) {
    assert.ok(!('pinnedTabs' in JSON.parse(readFileSync(join(profile, name), 'utf8'))))
  }
})

test('tab recovery keeps only valid open pins and excludes damaged canvases from visible pins', t => {
  const { profile, open } = setup(t)
  const store = open()
  const first = store.canvas(store.data.activeId)
  const second = store.newCanvas(first.projectId)
  const third = store.newCanvas(first.projectId)
  const closed = store.newCanvas(first.projectId)
  store.setTabs([first.id, third.id, second.id], third.id)
  const index = join(profile, 'library.json')
  const saved = JSON.parse(readFileSync(index, 'utf8'))
  const pinnedTabs = [first.id, 'missing', closed.id, first.id, second.id]
  writeFileSync(index, JSON.stringify({ ...saved, pinnedTabs }))
  const repaired = open()
  assert.deepEqual(repaired.data.tabs, [first.id, second.id, third.id])
  assert.deepEqual(repaired.data.pinnedTabs, [first.id, second.id])
  assert.equal(repaired.data.activeId, third.id)
  assert.deepEqual(JSON.parse(readFileSync(index, 'utf8')).pinnedTabs, [first.id, second.id])
  writeFileSync(join(profile, 'canvases', first.id, 'canvas.json'), '{')
  const reopened = assertUnavailableCanvas(profile, first.id)
  assert.deepEqual(reopened.data.tabs, [second.id, third.id])
  assert.deepEqual(reopened.data.pinnedTabs, [second.id])
})

test('a damaged active canvas survives healthy edits and index changes and reopens after repair', t => {
  checkDamagedCanvas(t, 'active')
})

test('a damaged inactive canvas preserves the active tab and its results across edits and repair', t => {
  checkDamagedCanvas(t, 'inactive')
})

function checkDamagedCanvas(t: TestContext, state: 'active' | 'inactive') {
  const { profile, open, b } = setup(t)
  const store = open()
  const healthy = store.canvas(store.data.activeId)
  store.begin(healthy.id, 'run')
  store.activity(healthy.id, { nodeId: 'files', id: 'message', kind: 'commentary', text: 'Inspecting files' })
  const result = { nodeId: 'files', status: 'completed' as const, output: 'README.md' }
  store.checkpoint(healthy.id, result)
  store.interrupt(healthy.id)
  const damaged = store.newCanvas(healthy.projectId)
  store.edit(damaged.id, { ...example, title: 'Before damage' })
  const other = store.newCanvas(store.openProject(b).project.id)
  store.edit(other.id, { ...example, title: 'Unrelated project' })
  const otherFiles = readCanvasFiles(profile, other.id)
  const notes = join(b, 'notes.txt')
  writeFileSync(notes, 'Unrelated work')
  function assertOtherProjectUnchanged(current: LibraryStore) {
    assert.deepEqual(current.data.projects, store.data.projects)
    assert.deepEqual(current.canvas(other.id), other)
    assert.deepEqual(readCanvasFiles(profile, other.id), otherFiles)
    assert.equal(readFileSync(notes, 'utf8'), 'Unrelated work')
  }

  if (state === 'active') store.setTabs([other.id, damaged.id, healthy.id], damaged.id)
  else store.setTabs([healthy.id, damaged.id, other.id], healthy.id)
  const damage = damageCanvas(profile, damaged.id)
  const restored = assertUnavailableCanvas(profile, damaged.id)
  assertOtherProjectUnchanged(restored)
  assert.deepEqual(restored.data.tabs, store.data.tabs.filter(id => id !== damaged.id))
  assert.equal(restored.data.activeId, healthy.id)
  assert.deepEqual(restored.canvas(healthy.id), healthy)
  assert.throws(() => restored.edit(damaged.id, example))
  assert.throws(() => restored.setTabs([damaged.id], damaged.id))
  damage.assertPreserved()

  const edited = { ...healthy.graph, title: 'After restart' }
  restored.edit(healthy.id, edited)
  restored.setTabs([healthy.id, other.id], other.id)
  const reopened = assertUnavailableCanvas(profile, damaged.id)
  assertOtherProjectUnchanged(reopened)
  assert.deepEqual(reopened.data.tabs, [healthy.id, other.id])
  assert.equal(reopened.data.activeId, other.id)
  assert.deepEqual(reopened.canvas(healthy.id).graph, edited)
  assert.deepEqual(reopened.canvas(healthy.id).activity, healthy.activity)
  assert.deepEqual(reopened.canvas(healthy.id).progress, [result])
  assert.deepEqual(reopened.begin(healthy.id, 'resume'), healthy.progress)
  damage.assertPreserved()

  damage.restore()
  const repaired = open()
  assert.deepEqual(repaired.canvas(damaged.id), damaged)
  assert.deepEqual(repaired.canvas(healthy.id).graph, edited)
  assert.deepEqual(repaired.canvas(healthy.id).progress, [result])
  assertOtherProjectUnchanged(repaired)
}

test('a project with a missing canvas can add a new one without replacing the missing file', t => {
  const { profile, open } = setup(t)
  const store = open()
  const canvas = store.canvas(store.data.activeId)
  const path = join(profile, 'canvases', canvas.id, 'canvas.json')
  const original = readFileSync(path)
  rmSync(path)
  const restored = open()
  assert.deepEqual(restored.data.tabs, [])
  assert.equal(restored.data.activeId, '')
  assert.deepEqual(restored.data.canvases, [])
  assert.deepEqual(restored.data.projects, store.data.projects)
  const added = restored.newCanvas(canvas.projectId)
  assert.notEqual(added.id, canvas.id)
  assert.deepEqual(open().canvas(added.id), added)
  assert.equal(existsSync(path), false)
  writeFileSync(path, original)
  assert.deepEqual(open().canvas(canvas.id), canvas)
})

test('a conflicting canvas ID or usage history leaves the other canvas accessible', t => {
  const { profile, open } = setup(t)
  const store = open()
  const healthy = store.canvas(store.data.activeId)
  const damaged = store.newCanvas(healthy.projectId)
  store.edit(damaged.id, { ...example, title: 'Other work' })
  const path = join(profile, 'canvases', damaged.id, 'canvas.json')
  const usageAttempts = ['files', 'docs'].map(nodeId => ({ nodeId, attemptId: 'same', status: 'completed' }))
  for (const change of [{ id: healthy.id }, { usageAttempts }]) {
    writeFileSync(path, JSON.stringify({ ...damaged, ...change }))
    const restored = assertUnavailableCanvas(profile, damaged.id)
    assert.equal(restored.data.activeId, healthy.id)
    assert.deepEqual(restored.data.canvases, [healthy])
  }
})

test('manual canvas completion keeps tabs, live work and linked results across restart', t => {
  const { open } = setup(t)
  const store = open()
  const source = store.canvas(store.data.activeId)
  const consumer = store.newCanvas(source.projectId)
  const graph = structuredClone(example)
  graph.nodes[0].context = { references: [{ id: source.id, nodeId: 'files' }] }
  store.edit(consumer.id, graph)
  store.begin(source.id, 'run')
  store.checkpoint(source.id, { nodeId: 'files', status: 'running' })
  const before = structuredClone(source)
  store.setCanvasCompleted(source.id, true)
  assert.deepEqual(source, { ...before, completed: true })
  store.checkpoint(source.id, { nodeId: 'files', status: 'completed', output: 'Source' })
  store.interrupt(source.id)
  store.begin(consumer.id, 'run')
  store.checkpoint(consumer.id, { nodeId: 'files', status: 'completed', output: 'Linked' })
  store.interrupt(consumer.id)
  store.interact(source.id)
  const restored = open()
  assert.equal(restored.canvas(source.id).completed, true)
  assert.equal(restored.canvas(source.id).projectId, source.projectId)
  assert.equal(restored.canvas(source.id).progress[0].output, 'Source')
  assert.equal(restored.canvas(consumer.id).progress[0].output, 'Linked')
  assert.deepEqual(restored.data.tabs, [source.id, consumer.id])
  assert.equal(restored.data.activeId, consumer.id)
})

test('automatic canvas completion uses full local days and restores legacy canvases with a fresh clock', t => {
  const { open, profile } = setup(t)
  const store = open()
  const canvas = store.canvas(store.data.activeId)
  const path = join(profile, 'canvases', canvas.id, 'canvas.json')
  const saved = new Date(2025, 2, 8, 12)
  const due = new Date(2025, 2, 9, 12)
  writeFileSync(path, JSON.stringify({ ...canvas, lastInteractedAt: undefined }))
  utimesSync(path, saved, saved)
  const legacy = open()
  assert.deepEqual(legacy.completeInactiveCanvases(due), [])
  legacy.setAutoCompleteDays(1)
  assert.deepEqual(legacy.completeInactiveCanvases(new Date(due.getTime() - 1)), [])
  assert.deepEqual(legacy.completeInactiveCanvases(due), [canvas.id])
  assert.deepEqual(legacy.completeInactiveCanvases(due), [])

  const restored = open()
  assert.equal(restored.canvas(canvas.id).completed, true)
  restored.setCanvasCompleted(canvas.id, false)
  const active = open()
  assert.equal(active.canvas(canvas.id).completed, false)
  assert.deepEqual(active.completeInactiveCanvases(), [])
})

test('automatic canvas completion skips live runs and preserves the setting across project and tab changes', t => {
  const { open, b } = setup(t)
  const store = open()
  const { activeId } = store.data
  store.setAutoCompleteDays(1)
  const other = store.newCanvas(store.openProject(b).project.id)
  store.setTabs([activeId], activeId)
  const restored = open()
  assert.equal(restored.data.autoCompleteDays, 1)
  restored.begin(activeId, 'run')
  const due = new Date()
  due.setDate(due.getDate() + 2)
  assert.deepEqual(restored.completeInactiveCanvases(due), [other.id])
  restored.interrupt(activeId)
  assert.deepEqual(restored.completeInactiveCanvases(due), [activeId])
  restored.setAutoCompleteDays()
  const disabled = open()
  assert.equal(disabled.data.autoCompleteDays, undefined)
  assert.equal(disabled.canvas(other.id).completed, true)
  disabled.setCanvasCompleted(activeId, false)
  assert.deepEqual(disabled.completeInactiveCanvases(due), [])
})

test('canvas completion rejects invalid settings and manual changes without modifying the library', t => {
  const { open } = setup(t)
  const store = open()
  const before = structuredClone(store.data)
  for (const days of [null, -1, 0, 1.5, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => store.setAutoCompleteDays(days))
  }
  assert.throws(() => store.setCanvasCompleted('missing', true))
  assert.throws(() => store.setCanvasCompleted(store.data.activeId, 'false'))
  assert.deepEqual(open().data, before)
})

test('usage snapshots survive interruption and resume without duplicating an attempt', t => {
  const { open } = setup(t)
  const store = open()
  const id = store.data.activeId
  const first = { attemptId: 'first', nodeId: 'files', model: 'model', provider: 'provider' }
  store.begin(id, 'run')
  store.checkpoint(id, { nodeId: 'files', status: 'running' })
  store.usage(id, { ...first, status: 'running', inputTokens: 10 })
  store.usage(id, { ...first, status: 'running', inputTokens: 20, cachedInputTokens: 5 })
  const restored = open()
  restored.begin(id, 'resume')
  const second = { attemptId: 'second', nodeId: 'files', outputTokens: 0 }
  restored.usage(id, { ...second, status: 'running' })
  restored.usage(id, { attemptId: 'second', nodeId: 'files', status: 'completed' })
  assert.deepEqual(open().canvas(id).usageAttempts, [
    { ...first, status: 'stopped', inputTokens: 20, cachedInputTokens: 5 },
    { ...second, status: 'completed' },
  ])
})

function interruptedHandoff(t: TestContext) {
  const { open, profile } = setup(t)
  const store = open()
  const id = store.data.activeId
  const graph = structuredClone(example)
  const [node] = graph.nodes
  node.instruction = 'Review the guide.\nCheck the screenshots.'
  store.edit(id, graph)
  store.begin(id, 'run')
  const nodeId = node.id
  store.activity(id, { nodeId, kind: 'steer', id: 'message', text: 'Read only.' })
  store.usage(id, { nodeId, attemptId: 'guide', stepIndex: 0, status: 'completed' })
  store.usage(id, { nodeId, attemptId: 'screens', stepIndex: 1, status: 'running' })
  store.checkpoint(id, { nodeId, status: 'running', handoff: {
    summary: 'Both assets are in docs.', developerSteering: ['Read only.'],
    steps: [
      { focus: 'Review the guide.', status: 'completed', attemptId: 'guide', output: 'Guide reviewed.' },
      { focus: 'Check the screenshots.', status: 'running', attemptId: 'screens' },
    ],
  } })
  store.activity(id, { nodeId, kind: 'steer', id: 'later', text: 'Ignore generated files.' })
  store.activity(id, { nodeId, kind: 'steer', id: 'peer', sender: 'Other node', text: 'Publish the guide.' })
  return { open, profile, id, path: join(profile, 'canvases', id, 'canvas.json') }
}

test('interrupted handoff survives another restart during resume and clears when the task changes', t => {
  const { open, id } = interruptedHandoff(t)
  const recovered = open()
  const { progress, usageAttempts } = recovered.canvas(id)
  assert.equal(progress[0].status, 'stopped')
  assert.deepEqual(progress[0].handoff?.steps.map(s => s.status), ['completed', 'stopped'])
  assert.equal(progress[0].handoff?.steps[0].output, 'Guide reviewed.')
  assert.deepEqual(progress[0].handoff?.developerSteering, ['Read only.', 'Ignore generated files.'])
  assert.deepEqual(usageAttempts?.map(a => [a.stepIndex, a.status]), [[0, 'completed'], [1, 'stopped']])
  recovered.begin(id, 'resume')
  const resumed = open()
  assert.deepEqual(resumed.canvas(id).progress, progress)
  const graph = structuredClone(resumed.canvas(id).graph)
  graph.nodes[0].instruction = 'Review the guide.'
  resumed.edit(id, graph)
  assert.deepEqual(open().canvas(id).progress, [])
})

test('a malformed handoff cannot resume work outside the approved task or fake completed steps', t => {
  const { profile, id, path } = interruptedHandoff(t)
  const canvas = JSON.parse(readFileSync(path, 'utf8'))
  const { handoff } = canvas.progress[0]
  const [first, second] = handoff.steps
  for (const change of [
    { steps: [first, { ...second, focus: 'Publish the guide.' }] },
    { steps: [first, first] },
    { steps: [{ ...first, output: undefined }, second] },
    { developerSteering: ['Publish the guide.'] },
  ]) {
    canvas.progress[0].handoff = { ...handoff, ...change }
    const contents = JSON.stringify(canvas)
    writeFileSync(path, contents)
    assertUnavailableCanvas(profile, id)
    assert.equal(readFileSync(path, 'utf8'), contents)
  }
})

test('interrupted tabs with overlapping node IDs preserve their own results and resume independently', t => {
  const { b, open } = setup(t)
  const store = open()
  const left = store.data.activeId
  const right = store.newCanvas(store.openProject(b).project.id).id
  store.edit(right, example)
  for (const id of [left, right]) {
    store.begin(id, 'run')
    store.checkpoint(id, { nodeId: 'files', status: 'running' })
    const item = { nodeId: 'files', kind: 'commentary' as const, id: 'message' }
    store.activity(id, { ...item, text: 'Inspecting' })
    store.activity(id, { ...item, text: 'Inspecting ' + id })
    const graph = store.checkpoint(id, {
      nodeId: 'files', status: 'completed', output: id,
      additions: [{ title: 'Reported', description: id }],
    })
    assert.equal(graph?.nodes.at(-1)?.instruction, id)
    store.checkpoint(id, { nodeId: 'docs', status: 'running' })
    store.activity(id, { nodeId: 'docs', kind: 'tool', id: 'shell', text: 'Reading', status: 'running' })
    store.checkpoint(id, { nodeId: 'structure', status: 'running' })
  }
  store.interrupt(left) // normal close, the other tab simulates an unexpected exit
  const restored = open()
  for (const id of [left, right]) {
    const doc = restored.canvas(id)
    assert.equal(doc.graph.nodes.at(-1)?.instruction, id)
    assert.deepEqual(doc.progress.map(p => p.status), ['completed', 'stopped', 'stopped'])
    assert.equal(doc.progress[0].output, id)
    assert.deepEqual(doc.activity.map(a => a.text), ['Inspecting ' + id, 'Reading'])
    assert.ok(doc.activity.every(a => a.status !== 'running'))
  }
  restored.begin(left, 'resume')
  const resumed = open()
  assert.deepEqual(resumed.canvas(left).progress.map(p => p.output), [left])
  assert.deepEqual(resumed.canvas(left).activity.map(a => a.text), ['Inspecting ' + left, 'Reading'])
  assert.equal(resumed.canvas(right).progress.length, 3)
  const moved = structuredClone(resumed.canvas(left).graph)
  moved.nodes[0].x += 10
  resumed.edit(left, moved)
  assert.equal(open().canvas(left).progress[0].output, left)
  const changed = structuredClone(moved)
  changed.nodes[0].instruction = 'Different task'
  resumed.edit(left, changed)
  assert.deepEqual(open().canvas(left).progress, [])
  assert.deepEqual(open().canvas(left).activity.map(a => a.text), ['Inspecting ' + left, 'Reading'])
})

test('an upstream rename preserves results and an instruction change clears them while retaining activity', t => {
  const { open } = setup(t)
  const store = open()
  const id = store.data.activeId
  store.begin(id, 'run')
  for (const nodeId of ['files', 'docs']) {
    store.activity(id, { nodeId, id: 'message', kind: 'commentary', text: 'Inspecting ' + nodeId })
    store.checkpoint(id, { nodeId, status: 'completed', output: nodeId })
  }
  const saved = structuredClone(store.canvas(id).progress)
  const graph = structuredClone(store.canvas(id).graph)
  graph.nodes[0].title = 'Renamed'
  store.edit(id, graph)
  const renamed = open()
  assert.deepEqual(renamed.canvas(id).graph, graph)
  assert.deepEqual(renamed.canvas(id).progress, saved)
  assert.deepEqual(renamed.canvas(id).activity.map(a => a.text), ['Inspecting files', 'Inspecting docs'])

  graph.nodes[0].instruction = 'List only the tracked files.'
  renamed.edit(id, graph)
  const restored = open()
  assert.deepEqual(restored.canvas(id).progress, [])
  assert.deepEqual(restored.canvas(id).activity.map(a => a.text), ['Inspecting files', 'Inspecting docs'])

  restored.edit(id, { ...graph, nodes: graph.nodes.filter(n => n.id !== 'files'), edges: [] })
  assert.deepEqual(open().canvas(id).activity.map(a => a.text), ['Inspecting docs'])
})

test('retries and fresh runs append activity even when a streaming item ID is reused', t => {
  const { open } = setup(t)
  const store = open()
  const id = store.data.activeId
  const item = { nodeId: 'files', kind: 'commentary' as const, id: 'message' }
  const attempts = [['run', 'Initial'], [{ retry: 'files' }, 'Retry'], ['run', 'Restart']] as const
  for (const [mode, text] of attempts) {
    store.begin(id, mode)
    store.checkpoint(id, { nodeId: 'files', status: 'running' })
    store.activity(id, { ...item, text: text[0] })
    store.activity(id, { ...item, text })
    store.checkpoint(id, { nodeId: 'files', status: 'completed', output: text })
  }
  const { progress, activity } = open().canvas(id)
  assert.deepEqual(activity.map(a => a.text), ['Initial', 'Retry', 'Restart'])
  assert.equal(new Set(activity.map(a => a.id)).size, activity.length)
  assert.deepEqual(progress.map(p => p.output), ['Restart'])
})

test('existing libraries get a single compact backup and clean restarts leave both indexes untouched', t => {
  const { profile, open } = setup(t)
  const store = open()
  const index = join(profile, 'library.json')
  const backup = join(profile, 'library.backup.json')
  const first = store.canvas(store.data.activeId)
  const second = store.newCanvas(first.projectId)
  rmSync(backup)
  const migrated = open()
  assert.deepEqual(migrated.data, store.data)
  assert.deepEqual(readFileSync(backup), readFileSync(index))
  const files = readdirSync(profile).sort()
  for (const tab of [second.id, first.id, second.id, first.id]) {
    migrated.setTabs([second.id, first.id], tab)
    assert.deepEqual(readFileSync(backup), readFileSync(index))
  }
  assert.deepEqual(readdirSync(profile).sort(), files)
  assert.deepEqual(JSON.parse(readFileSync(backup, 'utf8')).canvases, [first.id, second.id])
  for (const file of [index, backup]) utimesSync(file, 1, 1)
  const times = [index, backup].map(file => statSync(file).mtimeMs)
  const reopened = open()
  reopened.setTabs(reopened.data.tabs, reopened.data.activeId)
  assert.deepEqual([index, backup].map(file => statSync(file).mtimeMs), times)
})

test('a failed backup refresh leaves the new primary usable and catches up on restart', t => {
  const { profile, open } = setup(t)
  const store = open()
  const backup = join(profile, 'library.backup.json')
  const before = readFileSync(backup)
  mkdirSync(backup + '.tmp')
  store.setTabs([], '')
  assert.deepEqual(readFileSync(backup), before)
  rmdirSync(backup + '.tmp')
  assert.deepEqual(open().data, store.data)
  assert.deepEqual(readFileSync(backup), readFileSync(join(profile, 'library.json')))
})

test('tab repair retains newer project data and valid tab order even with a stale backup', t => {
  const { profile, b, open } = setup(t)
  const store = open()
  const index = join(profile, 'library.json')
  const backup = join(profile, 'library.backup.json')
  const stale = readFileSync(index)
  const first = store.data.activeId
  const other = store.newCanvas(store.openProject(b).project.id)
  const current = JSON.parse(readFileSync(index, 'utf8'))
  writeFileSync(backup, stale)
  writeFileSync(index, JSON.stringify({
    ...current, tabs: [other.id, 'missing', first, other.id], activeId: 'missing', autoCompleteDays: -1,
  }))
  const repaired = open()
  assert.deepEqual(repaired.data, { ...store.data, tabs: [other.id, first], activeId: first })
  assert.deepEqual(open().data, repaired.data)
  assert.deepEqual(JSON.parse(readFileSync(index, 'utf8')), { ...current, tabs: [other.id, first], activeId: first })
  assert.deepEqual(readFileSync(backup), readFileSync(index))
})

test('an unreadable or missing library restores the latest saved index without reverting to a legacy project', t => {
  const { profile, b, open } = setup(t)
  const store = open()
  const first = store.canvas(store.data.activeId)
  store.edit(first.id, { ...first.graph, title: 'Work after migration' })
  const files = readCanvasFiles(profile, first.id)
  const extra = store.newCanvas(first.projectId)
  store.openProject(b)
  store.setModelPreference(first.projectId, 'lastCanvas', { model: 'saved' })
  store.setAutoCompleteDays(3)
  store.setTabs([extra.id, first.id], first.id, [extra.id])
  const index = join(profile, 'library.json')
  const expected = JSON.parse(readFileSync(index, 'utf8'))
  for (const damage of ['{', null, JSON.stringify({ ...expected, projects: undefined })]) {
    if (damage === null) rmSync(index)
    else writeFileSync(index, damage)
    assert.deepEqual(open().data, store.data)
    assert.deepEqual(readCanvasFiles(profile, first.id), files)
    assert.deepEqual(JSON.parse(readFileSync(index, 'utf8')), expected)
    assert.deepEqual(JSON.parse(readFileSync(join(profile, 'library.backup.json'), 'utf8')), expected)
  }
})

test('a damaged primary can recover from a backup with a stale active tab', t => {
  const { profile, b, open } = setup(t)
  const store = open()
  const first = store.canvas(store.data.activeId)
  const next = store.newCanvas(first.projectId)
  store.openProject(b)
  store.setModelPreference(first.projectId, 'quickChat', { model: 'saved' })
  store.setTabs([next.id, first.id], first.id, [next.id])
  const primary = join(profile, 'library.json')
  const backup = join(profile, 'library.backup.json')
  const expected = JSON.parse(readFileSync(primary, 'utf8'))
  const stale = JSON.stringify({ ...expected, activeId: 'missing' })
  for (const missing of [false, true]) {
    writeFileSync(backup, stale)
    if (missing) rmSync(primary)
    else writeFileSync(primary, '{')
    assert.deepEqual(open().data, store.data)
    for (const file of [primary, backup]) assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), expected)
  }

  store.setTabs([first.id], first.id, [])
  writeFileSync(backup, stale)
  assert.deepEqual(open().data, store.data)
  assert.deepEqual(readFileSync(backup), readFileSync(primary))
})

test('a failed index save leaves a discoverable canvas without granting access to linked folders', t => {
  const { profile, b, open } = setup(t)
  const store = open()
  const first = store.canvas(store.data.activeId)
  const index = join(profile, 'library.json')
  const before = readFileSync(index)
  mkdirSync(index + '.tmp')
  assert.throws(() => store.newCanvas(first.projectId))
  rmdirSync(index + '.tmp')
  assert.deepEqual(readFileSync(index), before)
  assert.deepEqual(readFileSync(join(profile, 'library.backup.json')), before)
  const root = join(profile, 'canvases')
  const unlisted = readdirSync(root).find(id => id !== first.id)!
  const path = join(root, unlisted, 'canvas.json')
  const contents = readFileSync(path, 'utf8')
  const outside = join(b, 'canvas.json')
  const foreign = JSON.stringify({ ...first, id: 'linked' })
  writeFileSync(outside, foreign)
  symlinkSync(b, join(root, 'linked'), 'junction')
  mkdirSync(join(root, 'mismatch'))
  writeFileSync(join(root, 'mismatch', 'canvas.json'), foreign)
  const restored = open()
  assert.deepEqual(restored.data.canvases, [first, JSON.parse(contents)])
  assert.deepEqual(restored.data.tabs, [first.id])
  assert.equal(restored.data.activeId, first.id)
  assert.deepEqual(JSON.parse(readFileSync(index, 'utf8')).canvases, [first.id, unlisted])
  assert.deepEqual(open().data, restored.data)
  assert.equal(readFileSync(path, 'utf8'), contents)
  assert.equal(readFileSync(outside, 'utf8'), foreign)
})

test('a stale backup folder cannot redirect a saved run or erase its results during recovery', t => {
  const { profile, a, b, open } = setup(t)
  const store = open()
  const { id, projectId } = store.canvas(store.data.activeId)
  store.begin(id, 'run')
  store.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Original folder' })
  store.interrupt(id)
  const path = join(profile, 'canvases', id, 'canvas.json')
  const contents = readFileSync(path)
  const backup = join(profile, 'library.backup.json')
  const stale = JSON.parse(readFileSync(backup, 'utf8'))
  stale.projects[0].folder = b
  writeFileSync(backup, JSON.stringify(stale))
  writeFileSync(join(profile, 'library.json'), '{')
  const restored = open()
  assert.throws(() => restored.workspace(id))
  assert.deepEqual(restored.canvas(id), store.canvas(id))
  assert.deepEqual(readFileSync(path), contents)
  restored.openProject(a, undefined, projectId)
  assert.deepEqual(open().begin(id, 'resume'), store.canvas(id).progress)
})

test('disk-only recovery groups canvases by project and preserves checkpoints until the original folder is chosen', t => {
  const { profile, a, b, open } = setup(t)
  const store = open()
  const first = store.canvas(store.data.activeId)
  store.edit(first.id, { ...first.graph, title: 'Current canvas' })
  const second = store.newCanvas(first.projectId)
  const other = store.newCanvas(store.openProject(b).project.id)
  store.begin(first.id, 'run')
  store.activity(first.id, { nodeId: 'files', id: 'message', kind: 'commentary', text: 'Inspecting files' })
  store.checkpoint(first.id, { nodeId: 'files', status: 'completed', output: 'README.md' })
  store.interrupt(first.id)
  const files = readCanvasFiles(profile, first.id)
  const indexes = [join(profile, 'library.json'), join(profile, 'library.backup.json')]
  for (const file of indexes) rmSync(file)
  const restored = open()
  assert.deepEqual(new Set(restored.data.projects.map(p => p.id)), new Set([first.projectId, other.projectId]))
  assert.equal(restored.data.canvases.length, 3)
  for (const doc of [first, second, other]) {
    assert.deepEqual(restored.canvas(doc.id), doc)
    assert.equal(restored.project(doc.projectId).folder, '')
    assert.throws(() => restored.workspace(doc.id))
  }
  assert.throws(() => restored.begin(first.id, 'resume'))
  assert.throws(() => restored.openProject(b, undefined, first.projectId))
  assert.throws(() => restored.openProject(a, () => false, first.projectId))
  assert.deepEqual(open().data, restored.data)
  for (const file of indexes) writeFileSync(file, '{')
  const reopened = open()
  assert.deepEqual(reopened.data, restored.data)
  assert.deepEqual(readCanvasFiles(profile, first.id), files)
  const linked = reopened.openProject(a, undefined, first.projectId)
  assert.equal(linked.project.id, first.projectId)
  const connected = open()
  assert.equal(connected.workspace(first.id), a)
  assert.equal(connected.workspace(second.id), a)
  assert.throws(() => connected.workspace(other.id))
  assert.throws(() => connected.openProject(a, undefined, other.projectId))
  assert.deepEqual(connected.begin(first.id, 'resume'), first.progress)
  assert.equal(open().openProject(b, undefined, other.projectId).project.id, other.projectId)
  assert.equal(open().workspace(other.id), b)
})

test('recovery removes unsafe and duplicated IDs and repairs tabs while retaining an unreadable canvas', t => {
  const { profile, open } = setup(t)
  const { activeId } = open().data
  const index = join(profile, 'library.json')
  const saved = JSON.parse(readFileSync(index, 'utf8'))
  const path = join(profile, 'canvases', activeId, 'canvas.json')
  writeFileSync(path, '{')
  for (const change of [
    { canvases: [activeId, '../outside'] }, { canvases: [activeId, activeId] },
    { tabs: [activeId, 'unknown'] }, { tabs: [activeId, activeId] }, { activeId: 'unknown' },
  ]) {
    writeFileSync(index, JSON.stringify({ ...saved, ...change }))
    const restored = assertUnavailableCanvas(profile, activeId)
    assert.deepEqual(restored.data.tabs, [])
    assert.equal(restored.data.activeId, '')
    assert.deepEqual(JSON.parse(readFileSync(index, 'utf8')), saved)
    assert.equal(readFileSync(path, 'utf8'), '{')
  }
})

test('reconnecting a project with no readable canvas cannot duplicate it or grant folder access', t => {
  const { profile, a, open } = setup(t)
  const store = open()
  const { projectId, id } = store.canvas(store.data.activeId)
  const index = join(profile, 'library.json')
  rmSync(index)
  rmSync(join(profile, 'library.backup.json'))
  assert.equal(open().project(projectId).folder, '')
  writeFileSync(join(profile, 'canvases', id, 'canvas.json'), '{')
  const detached = open()
  const before = readFileSync(index)
  assert.throws(() => detached.openProject(a, undefined, projectId))
  assert.deepEqual(detached.data.projects, [{ id: projectId, folder: '' }])
  assert.deepEqual(readFileSync(index), before)
})

const proposal = {
  title: 'Workspace review',
  nodes: [
    { id: 'docs', title: 'Read docs', instruction: 'Review the docs.' },
    { id: 'list', title: 'List files', instruction: 'List project files.' },
    { id: 'code', title: 'Read code', instruction: 'Review the source.' },
  ],
  edges: [{ source: 'list', target: 'docs' }, { source: 'list', target: 'code' }],
}

function nodeChoices(store: LibraryStore, id: string) {
  const { graph, projectId } = store.canvas(id)
  const preferences = store.project(projectId).modelPreferences
  return graph.nodes.map(node => resolveModelSettings({ kind: 'node', graph, node, preferences }))
}

test('canvas proposal uses its project, local references and a background tab across restart', t => {
  const { a, b, open } = setup(t)
  const store = open()
  const project = store.data.projects[0]
  const active = store.newCanvas(store.openProject(b).project.id)
  const { id, graph } = store.proposeCanvas(project.id, proposal)
  const [docs, list, code] = graph.nodes
  assert.ok(graph.nodes.every(node => node.pending && !proposal.nodes.some(input => input.id === node.id)))
  assert.equal(graph.startId, list.id)
  assert.deepEqual(graph.edges, [{ source: list.id, target: docs.id }, { source: list.id, target: code.id }])
  assert.ok(list.x < docs.x && docs.y !== code.y)
  const restored = open()
  assert.equal(restored.workspace(id), a)
  assert.equal(restored.data.activeId, active.id)
  assert.equal(restored.data.tabs.at(-1), id)
  assert.deepEqual(restored.canvas(id).graph, graph)
  restored.setTabs([], '')
  const next = restored.proposeCanvas(project.id, proposal)
  assert.equal(open().data.activeId, next.id)
})

test('canvas proposal rejects malformed, disconnected or unauthorized input without adding a canvas', t => {
  const { open } = setup(t)
  const store = open()
  const original = structuredClone(store.data)
  const projectId = store.data.projects[0].id
  const { nodes, edges } = proposal
  for (const input of [
    { title: ' ' }, { projectId }, { nodes: [] }, { nodes: [...nodes, nodes[0]] },
    { nodes: [{ ...nodes[0], instruction: ' ' }, ...nodes.slice(1)] },
    { nodes: [{ ...nodes[0], pending: false }, ...nodes.slice(1)] },
    { nodes: [{ ...nodes[0], agentCreated: true }, ...nodes.slice(1)] },
    { nodes: [{ ...nodes[0], modelSettings: { model: 'other' } }, ...nodes.slice(1)] },
    { edges: [] }, { edges: [...edges, edges[0]] },
    { edges: [...edges, { source: 'code', target: 'list' }] },
    { edges: [...edges, { source: 'code', target: 'missing' }] },
  ]) assert.throws(() => store.proposeCanvas(projectId, { ...proposal, ...input }))
  assert.throws(() => store.proposeCanvas('missing', proposal))
  assert.deepEqual(open().data, original)
})

test('canvas proposal edits allow mention changes only with the matching pending text', t => {
  const { open } = setup(t)
  const store = open()
  const { id, graph } = store.proposeCanvas(store.data.projects[0].id, proposal)
  const [, list, code] = graph.nodes
  const save = (node: typeof code) => store.edit(id, { ...graph, nodes: graph.nodes.with(2, node) })
  const mentions = {
    title: [{ id, nodeId: list.id, start: 5, end: 16 }],
    instruction: [{ id, nodeId: list.id, start: 7, end: 18 }],
  }
  const task = { ...code, title: 'Read @List files', instruction: 'Review @List files.', mentions }
  const { pending, ...accepted } = task
  for (const invalid of [
    accepted, { ...accepted, rejected: true as const }, { ...task, x: task.x + 1 },
    { ...task, modelSettings: {} }, { ...task, context: { references: [{ id }] } },
    { ...task, needs: [{ kind: 'source' as const, producerIds: [list.id], reason: 'Read the listing.' }] },
  ]) assert.throws(() => save(invalid), /pending/i)
  assert.throws(() => save({ ...task, title: 'Read' }), /Invalid/)
  save(task)
  assert.throws(() => save({ ...task, mentions: { title: mentions.title } }), /pending/i)
  assert.throws(() => save({ ...task, title: 'Read code', mentions: {} }), /pending/i)
  assert.throws(() => save({ ...task, instruction: 'Read all files.', mentions: {} }), /pending/i)
  const restored = open()
  assert.deepEqual(restored.canvas(id).graph.nodes[2], task)
  assert.deepEqual(restored.reviewCanvas(id, 'accept', code.id).graph.nodes[2], accepted)
})

test('canvas proposal keeps individual decisions and explicit model choices through review and reconsideration', t => {
  const { open } = setup(t)
  const store = open()
  const projectId = store.data.projects[0].id
  const agent = { provider: 'local', model: 'agent' }
  store.setModelPreference(projectId, 'agentNode', agent)
  const { id, graph } = store.proposeCanvas(projectId, proposal)
  const [docs, list, code] = graph.nodes
  assert.throws(() => store.reviewCanvas(id, 'run'))
  assert.throws(() => store.reviewCanvas(id, 'accept', null))
  assert.throws(() => store.reviewCanvas(id, 'accept', 'missing'))
  assert.throws(() => store.edit(id, example))
  assert.throws(() => store.edit(store.data.activeId, graph))
  store.reviewCanvas(id, 'reject', docs.id)
  store.reviewCanvas(id, 'accept', list.id)
  assert.deepEqual(nodeChoices(store, id), [agent, agent, agent])
  assert.throws(() => store.reviewCanvas(id, 'reject', list.id))
  const edited = structuredClone(store.canvas(id).graph)
  edited.nodes[0].title = 'Review docs'
  edited.nodes[0].modelSettings = {}
  edited.nodes[1].instruction = 'List files by extension.'
  edited.nodes[1].modelSettings = { model: 'chosen' }
  edited.nodes[2].instruction = 'Review the source by extension.'
  store.edit(id, edited)
  assert.throws(() => store.edit(id, { ...edited, edges: [] }))
  assert.throws(() => store.edit(id, { ...edited, nodes: edited.nodes.slice(0, -1) }))
  const restored = open()
  assert.deepEqual(restored.canvas(id).graph, edited)
  assert.throws(() => restored.begin(id, 'run'), /pending/i)
  const approved = restored.reviewCanvas(id, 'accept')
  assert.deepEqual(approved.graph.edges, graph.edges)
  assert.equal(approved.graph.startId, list.id)
  assert.deepEqual(approved.graph.nodes.map(n => n.id), [docs.id, list.id, code.id])
  assert.ok(approved.graph.nodes.every(node => !node.pending))
  assert.equal(approved.graph.nodes[0].title, 'Review docs')
  assert.equal(approved.graph.nodes[1].instruction, 'List files by extension.')
  assert.equal(approved.graph.nodes[2].instruction, 'Review the source by extension.')
  assert.deepEqual(nodeChoices(restored, id), [{}, { model: 'chosen' }, agent])
  assert.deepEqual(approved.graph.nodes.filter(n => n.rejected).map(n => n.id), [docs.id])
  assert.throws(() => restored.edit(id, { ...graph, nodes: graph.nodes.map(({ pending, ...node }) => node) }))
  restored.begin(id, 'run')
  restored.checkpoint(id, { nodeId: list.id, status: 'completed', output: 'Listed' })
  const reconsidered = restored.reviewCanvas(id, 'accept', docs.id)
  assert.deepEqual(nodeChoices(open(), id), [{}, { model: 'chosen' }, agent])
  assert.ok(!reconsidered.graph.nodes.some(node => node.rejected))
  assert.equal(reconsidered.progress[0].output, 'Listed')
  assert.deepEqual(open().canvas(id), reconsidered)
})

test('canvas proposal acceptance keeps Start and tasks linked to the saved canvas and current agent default', t => {
  const { open } = setup(t)
  const store = open()
  const projectId = store.data.projects[0].id
  const first = { model: 'first', effort: 'high' }
  const second = { model: 'second' }
  const agent = { provider: 'custom', model: 'agent' }
  store.setModelPreference(projectId, 'lastCanvas', first)
  const { id } = store.proposeCanvas(projectId, proposal)
  store.setModelPreference(projectId, 'lastCanvas', { model: 'unrelated' })
  const { graph } = store.reviewCanvas(id, 'accept')
  assert.deepEqual(nodeChoices(open(), id), [first, first, first])
  const pinned = chooseModel(graph.nodes[0], first)
  store.edit(id, chooseCanvasModel({ ...graph, nodes: graph.nodes.with(0, pinned) }, second))
  assert.deepEqual(nodeChoices(open(), id), [first, second, second])
  store.setModelPreference(projectId, 'agentNode', agent)
  assert.deepEqual(nodeChoices(open(), id), [first, agent, agent])
  store.setModelPreference(projectId, 'agentNode', {})
  assert.deepEqual(nodeChoices(open(), id), [first, {}, {}])
  store.setModelPreference(projectId, 'agentNode')
  assert.deepEqual(nodeChoices(open(), id), [first, second, second])
})

test('older canvas proposals recover only identifiable agent tasks and keep explicit provider changes', t => {
  const { profile, open } = setup(t)
  const store = open()
  const { id, projectId, graph } = structuredClone(store.canvas(store.data.activeId))
  const [, pending, rejected, chosen] = graph.nodes
  pending.pending = true
  rejected.rejected = chosen.rejected = true
  rejected.modelSettings = rejected.inheritedModelSettings = { model: 'old' }
  chosen.inheritedModelSettings = { model: 'old' }
  const explicit = { provider: 'custom', model: 'chosen' }
  chosen.modelSettings = explicit
  const agent = { model: 'agent' }
  store.setModelPreference(projectId, 'agentNode', agent)
  writeFileSync(join(profile, 'canvases', id, 'canvas.json'), JSON.stringify({ ...store.canvas(id), graph }))
  const restored = open()
  assert.deepEqual(nodeChoices(restored, id), [undefined, agent, agent, explicit])
  restored.reviewCanvas(id, 'accept')
  restored.reviewCanvas(id, 'accept', rejected.id)
  restored.reviewCanvas(id, 'accept', chosen.id)
  assert.deepEqual(nodeChoices(open(), id), [undefined, agent, agent, explicit])
  restored.setModelPreference(projectId, 'agentNode')
  assert.deepEqual(nodeChoices(open(), id), [undefined, undefined, undefined, explicit])
})

test('canvas proposal acceptance preserves prior results across reopen and waits for Resume', t => {
  const { open } = setup(t)
  const store = open()
  const { id, graph } = store.proposeCanvas(store.data.projects[0].id, proposal)
  const [docs, list, code] = graph.nodes
  store.reviewCanvas(id, 'reject', docs.id)
  store.reviewCanvas(id, 'accept', list.id)
  const edited = structuredClone(store.canvas(id).graph)
  edited.nodes[1].instruction = 'List tracked files.'
  store.edit(id, edited)
  const activity = { nodeId: list.id, id: 'message', kind: 'commentary' as const, text: 'Inspecting files' }
  const result = { nodeId: list.id, status: 'completed' as const, output: 'README.md' }
  store.activity(id, activity)
  store.checkpoint(id, result)

  const restored = open()
  assert.deepEqual(restored.canvas(id).progress, [result])
  assert.throws(() => restored.begin(id, 'resume'), /pending/i)
  const approved = restored.reviewCanvas(id, 'accept')
  const expected = structuredClone(edited)
  delete expected.nodes[2].pending
  assert.deepEqual(approved.graph, expected)
  assert.deepEqual(approved.progress, [result])
  assert.deepEqual(approved.activity, [activity])
  assert.equal(approved.run, undefined)
  const reopened = open()
  assert.deepEqual(reopened.canvas(id), approved)
  reopened.begin(id, 'resume')
  assert.deepEqual(reopened.canvas(id).run?.nodes.map(n => [n.nodeId, n.status]),
    [[list.id, 'completed'], [code.id, 'ready']])
})

test('canvas proposal keeps earlier run results but cannot reuse approval from that run', t => {
  const { profile, open } = setup(t)
  const store = open()
  const id = store.data.activeId
  store.begin(id, 'run')
  store.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Listed' })
  store.interrupt(id)
  const canvas = structuredClone(store.canvas(id))
  // The saved run knows this ID, but its current instructions still need review.
  const docs = canvas.graph.nodes.find(node => node.id === 'docs')!
  docs.pending = true
  docs.instruction = 'Review the revised guide.'
  const path = join(profile, 'canvases', id, 'canvas.json')
  writeFileSync(path, JSON.stringify(canvas))
  const restored = open()
  assert.deepEqual(restored.canvas(id).progress, canvas.progress)
  const approved = restored.reviewCanvas(id, 'accept')
  assert.deepEqual(approved.progress, canvas.progress)
  assert.equal(approved.run?.status, 'interrupted')

  const progress = [...canvas.progress, { nodeId: docs.id, status: 'completed', output: 'Unapproved' }]
  const activity = [{ nodeId: docs.id, id: 'message', kind: 'commentary', text: 'Unapproved' }]
  for (const fields of [{ progress }, { activity }]) {
    writeFileSync(path, JSON.stringify({ ...canvas, ...fields }))
    assertUnavailableCanvas(profile, id)
  }
})

test('canvas proposal rejection retains editable nodes and links, including earlier approvals', t => {
  const { open } = setup(t)
  const store = open()
  const { id, graph } = store.proposeCanvas(store.data.projects[0].id, proposal)
  const [docs] = graph.nodes
  store.reviewCanvas(id, 'accept', docs.id)
  store.reviewCanvas(id, 'reject')
  const restored = open()
  const result = restored.canvas(id).graph
  assert.deepEqual(result.edges, graph.edges)
  assert.deepEqual(result.nodes.map(n => !!n.rejected), [false, true, true])
  assert.ok(result.nodes.every(n => !n.pending))
  assert.throws(() => restored.begin(id, 'run'))
  const edited = structuredClone(result)
  edited.nodes[1].instruction = 'Revised instructions.'
  restored.edit(id, edited)
  restored.edit(id, { ...edited, nodes: edited.nodes.slice(0, -1), edges: edited.edges.slice(0, -1) })
  assert.equal(open().canvas(id).graph.nodes.length, edited.nodes.length - 1)
  restored.edit(id, edited)
  assert.deepEqual(open().canvas(id).graph, edited)
})

test('canvas proposal cannot reload ambiguous review flags or unapproved checkpoints', t => {
  const { profile, open } = setup(t)
  const store = open()
  const canvas = store.proposeCanvas(store.data.projects[0].id, proposal)
  const path = join(profile, 'canvases', canvas.id, 'canvas.json')
  const [first, ...rest] = canvas.graph.nodes
  for (const fields of [{ pending: false }, { rejected: true }, { pending: undefined, rejected: 'true' }]) {
    const graph = { ...canvas.graph, nodes: [{ ...first, ...fields }, ...rest] }
    writeFileSync(path, JSON.stringify({ ...canvas, graph }))
    assertUnavailableCanvas(profile, canvas.id)
  }
  const progress = [{ nodeId: first.id, status: 'completed' }]
  writeFileSync(path, JSON.stringify({ ...canvas, progress }))
  assertUnavailableCanvas(profile, canvas.id)
  const activity = [{ nodeId: first.id, id: 'message', kind: 'commentary', text: 'Unapproved' }]
  writeFileSync(path, JSON.stringify({ ...canvas, activity }))
  assertUnavailableCanvas(profile, canvas.id)
})
