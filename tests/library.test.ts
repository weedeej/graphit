// node_modules/.bin/esbuild tests/library.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { example } from '../src/shared'

function setup(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-checkpoints-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const a = join(profile, 'first')
  const b = join(profile, 'second')
  mkdirSync(a)
  mkdirSync(b)
  return { profile, a, b, open: () => new LibraryStore(profile, a) }
}

test('migration leaves legacy files and snapshots intact and versions each canvas separately', t => {
  const { profile, b, open } = setup(t)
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

test('open tabs survive restart and closed canvases keep their project and run folders', t => {
  const { open, a, b } = setup(t)
  const store = open()
  const first = store.canvas(store.data.activeId)
  const second = store.newCanvas(first.projectId)
  const other = store.openProject(b).canvas
  store.setTabs([other.id, second.id], second.id)
  assert.throws(() => store.setTabs([first.id], other.id))
  const restored = open()
  assert.deepEqual(restored.data.tabs, [other.id, second.id])
  assert.equal(restored.data.activeId, second.id)
  assert.equal(restored.workspace(first.id), a)
  assert.equal(restored.workspace(other.id), b)
  assert.equal(restored.openProject(a).canvas.id, second.id)
  assert.equal(restored.data.projects.length, 2)
  restored.setTabs([], '')
  const closed = open()
  assert.deepEqual(closed.data.tabs, [])
  assert.equal(closed.data.canvases.length, 3)
  assert.equal(closed.openProject(b).canvas.id, other.id)
  assert.throws(() => closed.workspace('../outside'))
})

test('interrupted tabs with overlapping node IDs preserve their own results and resume independently', t => {
  const { b, open } = setup(t)
  const store = open()
  const left = store.data.activeId
  const right = store.openProject(b).canvas.id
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

test('editing an upstream task invalidates results but keeps activity until its task is deleted', t => {
  const { open } = setup(t)
  const store = open()
  const id = store.data.activeId
  store.begin(id, 'run')
  for (const nodeId of ['files', 'docs']) {
    store.activity(id, { nodeId, id: 'message', kind: 'commentary', text: 'Inspecting ' + nodeId })
    store.checkpoint(id, { nodeId, status: 'completed', output: nodeId })
  }
  const graph = structuredClone(store.canvas(id).graph)
  graph.nodes[0].title = 'Renamed'
  store.edit(id, graph)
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

test('invalid library data cannot overwrite a saved canvas or silently revert to an old project', t => {
  const { profile, open } = setup(t)
  const store = open()
  const path = join(profile, 'canvases', store.data.activeId, 'canvas.json')
  const contents = readFileSync(path, 'utf8')
  writeFileSync(join(profile, 'library.json'), '{')
  assert.throws(open)
  assert.equal(readFileSync(path, 'utf8'), contents)
  assert.equal(readFileSync(join(profile, 'library.json'), 'utf8'), '{')
})
