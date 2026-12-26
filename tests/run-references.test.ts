// node_modules/.bin/esbuild tests/run-references.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { example } from '../src/shared'

function setup(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-references-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const open = () => new LibraryStore(profile, profile)
  const store = open()
  const { id, projectId } = store.canvas(store.data.activeId)
  const source = store.newCanvas(projectId)
  store.edit(source.id, structuredClone(example))
  return { store, open, id, source }
}

function complete(store: LibraryStore, id: string, nodeId: string, output = nodeId) {
  store.checkpoint(id, { nodeId, status: 'running' })
  store.checkpoint(id, { nodeId, status: 'completed', output })
}

function run(store: LibraryStore, id: string) {
  store.begin(id, 'run')
  for (const node of example.nodes) complete(store, id, node.id)
}

test('recovery checks a linked node without tracking its detached whole-canvas mention', t => {
  const { store, open, id, source } = setup(t)
  const graph = structuredClone(example)
  const docs = graph.nodes[1]
  docs.title = '@Notes'
  docs.mentions = { title: [{ id: source.id, start: 0, end: 6 }] }
  docs.context = { references: [{ id: source.id, nodeId: 'files' }], detachedMentions: [{ id: source.id }] }
  store.edit(id, graph)
  run(store, id)
  const edited = structuredClone(source.graph)
  edited.nodes[1].instruction = 'Unrelated edit'
  store.edit(source.id, edited)
  const reopened = open()
  assert.deepEqual(reopened.canvas(id).progress.map(p => p.output), ['files', 'docs', 'structure', 'overview'])
  edited.nodes[0].instruction = 'Revised instructions'
  reopened.edit(source.id, edited)
  assert.deepEqual(reopened.begin(id, 'resume').map(p => p.output), ['files', 'structure'])
})

test('changing live mention targets invalidates the task even with both snapshots detached', t => {
  const { store, open, id, source } = setup(t)
  const other = store.newCanvas(source.projectId)
  const graph = structuredClone(example)
  const docs = graph.nodes[1]
  docs.title = '@Notes'
  docs.mentions = { title: [{ id: source.id, start: 0, end: 6 }] }
  docs.context = { detachedMentions: [{ id: source.id }, { id: other.id }] }
  store.edit(id, graph)
  run(store, id)
  const edited = structuredClone(graph)
  edited.nodes[1].mentions!.title![0].id = other.id
  store.edit(id, edited)
  assert.deepEqual(open().canvas(id).progress.map(p => p.output), ['files', 'structure'])
})

test('reopening keeps unrelated results but drops a changed node reference and its dependents', t => {
  const { store, open, id, source } = setup(t)
  store.begin(source.id, 'run')
  complete(store, source.id, 'files', 'Original output')
  const graph = structuredClone(example)
  graph.nodes[1].instruction = 'Read @Files'
  graph.nodes[1].mentions = { instruction: [{ id: source.id, nodeId: 'files', start: 5, end: 11 }] }
  store.edit(id, graph)
  run(store, id)

  const edited = structuredClone(source.graph)
  edited.title = 'Renamed'
  edited.nodes[0].x += 10
  edited.nodes[1].instruction = 'Unrelated edit'
  store.edit(source.id, edited)
  const reopened = open()
  assert.deepEqual(reopened.canvas(id).progress.map(p => p.output), ['files', 'docs', 'structure', 'overview'])

  reopened.begin(source.id, { retry: 'files' })
  complete(reopened, source.id, 'files', 'Revised output')
  assert.deepEqual(open().canvas(id).progress.map(p => p.output), ['files', 'structure'])
})

test('resume checks the instructions of a canvas mentioned in the title even without any outputs', t => {
  const { store, open, id, source } = setup(t)
  const graph = structuredClone(example)
  graph.nodes[1].title = '@Notes'
  graph.nodes[1].mentions = { title: [{ id: source.id, start: 0, end: 6 }] }
  store.edit(id, graph)
  run(store, id)
  const moved = structuredClone(source.graph)
  moved.nodes[1].y += 10
  store.edit(source.id, moved)
  const reopened = open()
  assert.deepEqual(reopened.canvas(id).progress.map(p => p.output), ['files', 'docs', 'structure', 'overview'])
  const edited = structuredClone(source.graph)
  edited.nodes[1].instruction = 'Revised instructions'
  reopened.edit(source.id, edited)
  reopened.begin(id, 'resume')
  assert.deepEqual(reopened.canvas(id).progress.map(p => p.output), ['files', 'structure'])
})

function changedChain(t: TestContext) {
  const { store, open, id, source } = setup(t)
  const original = store.newCanvas(source.projectId)
  store.edit(original.id, structuredClone(example))
  for (const [consumer, target] of [[source.id, original.id], [id, source.id]]) {
    const node = structuredClone(example.nodes[0])
    node.instruction = 'Read @Files'
    node.mentions = { instruction: [{ id: target, nodeId: 'files', start: 5, end: 11 }] }
    store.edit(consumer, { title: 'Review', nodes: [node], edges: [] })
    store.begin(consumer, 'run')
    complete(store, consumer, 'files')
    store.interrupt(consumer)
    assert.deepEqual(store.canvas(consumer).progress.map(p => p.output), ['files'])
  }
  const edited = structuredClone(original.graph)
  edited.nodes[0].instruction = 'Revised instructions'
  store.edit(original.id, edited)
  return { store, open, id, source }
}

test('reopening invalidates a chain of linked results even when the consumer opens first', t => {
  const { open, id, source } = changedChain(t)
  const restored = open()
  assert.deepEqual(restored.canvas(source.id).progress, [])
  assert.deepEqual(restored.canvas(id).progress, [])
})

test('resume rechecks a chain of linked results in the current session', t => {
  const { store, id } = changedChain(t)
  assert.deepEqual(store.begin(id, 'resume'), [])
  assert.deepEqual(store.canvas(id).progress, [])
})

test('resume follows attached visual references but skips detached and unreachable links', t => {
  const { store, id, source } = changedChain(t)
  const graph = structuredClone(store.canvas(id).graph)
  const target = { id: source.id, nodeId: 'files' }
  graph.nodes[0].context = { detachedMentions: [target] }
  graph.nodes.push({ ...example.nodes[1], context: { references: [target] } })
  store.edit(id, graph)
  store.begin(id, 'resume')
  complete(store, id, 'files')
  store.interrupt(id)
  assert.deepEqual(store.canvas(source.id).progress.map(p => p.output), ['files'])

  const linked = structuredClone(graph)
  linked.nodes[0].instruction = 'Read the linked report'
  delete linked.nodes[0].mentions
  linked.nodes[0].context = { references: [target] }
  store.edit(id, linked)
  store.begin(id, 'resume')
  assert.deepEqual(store.canvas(source.id).progress, [])
})

test('self references survive completion, generated additions and subsequent progress on the same canvas', t => {
  const { store, open, id } = setup(t)
  const graph = structuredClone(example)
  const [first] = graph.nodes
  first.title = '@Here'
  first.instruction = 'Review @Self'
  first.mentions = {
    title: [{ id, start: 0, end: 5 }],
    instruction: [{ id, nodeId: first.id, start: 7, end: 12 }],
  }
  store.edit(id, graph)
  store.begin(id, 'run')
  store.checkpoint(id, { nodeId: first.id, status: 'running' })
  store.checkpoint(id, {
    nodeId: first.id, status: 'completed', output: 'Ready',
    additions: [{ title: 'Report', description: 'Generated by this task' }],
  })
  complete(store, id, 'docs')
  const reopened = open()
  reopened.begin(id, 'resume')
  assert.deepEqual(reopened.canvas(id).progress.map(p => p.output), ['Ready', 'docs'])
})
