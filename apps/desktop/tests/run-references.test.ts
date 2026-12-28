// node_modules/.bin/esbuild tests/run-references.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { example } from './example.mjs'

function setup(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-references-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const open = () => new LibraryStore(profile)
  const store = open()
  const { id, projectId } = store.newCanvas(store.openProject(profile).project.id)
  const source = store.newCanvas(projectId)
  store.edit(source.id, structuredClone(example))
  return { store, open, id, source, profile }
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

test('reopening keeps a renamed linked node and its consumers until its output changes', t => {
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
  edited.nodes[0].title = 'Inventory'
  edited.nodes[0].x += 10
  edited.nodes[1].instruction = 'Unrelated edit'
  store.edit(source.id, edited)
  const reopened = open()
  assert.deepEqual(reopened.canvas(source.id).progress.map(p => p.output), ['Original output'])
  assert.deepEqual(reopened.canvas(id).progress.map(p => p.output), ['files', 'docs', 'structure', 'overview'])

  reopened.begin(source.id, { retry: 'files' })
  complete(reopened, source.id, 'files', 'Revised output')
  assert.deepEqual(open().canvas(id).progress.map(p => p.output), ['files', 'structure'])
})

test('a legacy linked checkpoint survives a later rename only if its original inputs still match', t => {
  const { store, open, id, source, profile } = setup(t)
  const graph = structuredClone(example)
  const [files] = source.graph.nodes
  graph.nodes[1].context = { references: [{ id: source.id, nodeId: files.id }] }
  store.edit(id, graph)
  run(store, id)

  // Older profiles recorded the title along with the linked task's instruction.
  const legacy = structuredClone(store.canvas(id))
  const link = legacy.run!.nodes.find(n => n.nodeId === 'docs')!
  const node = { id: files.id, title: files.title, instruction: files.instruction }
  link.referenceKey = createHash('sha256').update(JSON.stringify([{ id: source.id, node }])).digest('hex')
  const path = join(profile, 'canvases', id, 'canvas.json')
  writeFileSync(path, JSON.stringify(legacy))
  const upgraded = open()
  const renamed = structuredClone(source.graph)
  renamed.nodes[0].title = 'Inventory'
  upgraded.edit(source.id, renamed)
  assert.deepEqual(open().begin(id, 'resume').map(p => p.output), ['files', 'docs', 'structure', 'overview'])

  // A source changed before the first upgrade cannot establish the old checkpoint's validity.
  const changed = structuredClone(source.graph)
  changed.nodes[0].instruction = 'List only the tracked files.'
  upgraded.edit(source.id, changed)
  writeFileSync(path, JSON.stringify(legacy))
  assert.deepEqual(open().begin(id, 'resume').map(p => p.output), ['files', 'structure'])
})

test('an unreadable source invalidates attached links and their consumers even without saved reference keys', t => {
  const { store, open, id, source, profile } = setup(t)
  const original = store.newCanvas(source.projectId)
  store.edit(original.id, structuredClone(example))
  const path = (id: string) => join(profile, 'canvases', id, 'canvas.json')

  const linked = structuredClone(example)
  const [, docs, structure] = linked.nodes
  docs.context = { references: [{ id: original.id, nodeId: 'files' }] }
  structure.title = '@Notes'
  structure.mentions = { title: [{ id: original.id, start: 0, end: 6 }] }
  structure.context = { detachedMentions: [{ id: original.id }] }
  store.edit(source.id, linked)
  run(store, source.id)
  const saved = structuredClone(store.canvas(source.id))
  delete saved.run!.nodes.find(node => node.nodeId === docs.id)!.referenceKey
  writeFileSync(path(source.id), JSON.stringify(saved))

  const consumer = structuredClone(example)
  for (const task of consumer.nodes.slice(1, 3)) {
    task.instruction = 'Review @Report'
    task.mentions = { instruction: [{ id: source.id, nodeId: task.id, start: 7, end: 14 }] }
  }
  store.edit(id, consumer)
  run(store, id)
  // Older consumers have only their graph and progress, and may load before the source.
  writeFileSync(path(id), JSON.stringify({ ...store.canvas(id), run: undefined }))
  writeFileSync(path(original.id), '{')

  const restored = open()
  for (const canvasId of [source.id, id]) {
    assert.deepEqual(restored.canvas(canvasId).progress.map(p => p.output), ['files', 'structure'])
    const { plan } = restored.dispatch(canvasId, 'resume')
    assert.deepEqual(plan.retained.map(p => p.output), ['files', 'structure'])
    assert.deepEqual(plan.pending.map(node => node.id), ['docs', 'overview'])
  }
})

test('a legacy mention cannot resume from a digest of the empty reference list when its canvas is unreadable', t => {
  const { store, open, id, source, profile } = setup(t)
  const graph = structuredClone(example)
  graph.nodes[1].title = '@Notes'
  graph.nodes[1].mentions = { title: [{ id: source.id, start: 0, end: 6 }] }
  store.edit(id, graph)
  run(store, id)
  const saved = structuredClone(store.canvas(id))
  const docs = saved.run!.nodes.find(node => node.nodeId === 'docs')!
  docs.referenceKey = createHash('sha256').update('[]').digest('hex')
  writeFileSync(join(profile, 'canvases', id, 'canvas.json'), JSON.stringify(saved))
  writeFileSync(join(profile, 'canvases', source.id, 'canvas.json'), '{')
  assert.deepEqual(open().begin(id, 'resume').map(p => p.output), ['files', 'structure'])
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
  moved.nodes[1].title = 'Documentation'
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

test('same-canvas references survive completion, additions and a rename around a title mention', t => {
  const { store, open, id } = setup(t)
  const graph = structuredClone(example)
  const [first, docs] = graph.nodes
  first.title = '@Here'
  first.instruction = 'Review @Self'
  first.mentions = {
    title: [{ id, start: 0, end: 5 }],
    instruction: [{ id, nodeId: first.id, start: 7, end: 12 }],
  }
  docs.context = { references: [{ id, nodeId: first.id }] }
  store.edit(id, graph)
  store.begin(id, 'run')
  store.checkpoint(id, { nodeId: first.id, status: 'running' })
  store.checkpoint(id, {
    nodeId: first.id, status: 'completed', output: 'Ready',
    additions: [{ title: 'Report', description: 'Generated by this task' }],
  })
  complete(store, id, 'docs')
  const renamed = structuredClone(store.canvas(id).graph)
  renamed.nodes[0].title = 'Review @Here'
  renamed.nodes[0].mentions!.title = [{ id, start: 7, end: 12 }]
  store.edit(id, renamed)
  const reopened = open()
  reopened.begin(id, 'resume')
  assert.deepEqual(reopened.canvas(id).progress.map(p => p.output), ['Ready', 'docs'])
})
