// node_modules/.bin/esbuild tests/legacy-restart.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { prepareRun } from '../src/plan'
import type { Progress, WorkHandoff } from '../src/shared'
import { example } from './example.mjs'

const files: Progress = { nodeId: 'files', status: 'completed', output: 'Mapped.' }
const review: Progress = {
  nodeId: 'docs', status: 'completed', output: 'Reviewed.',
  additions: [{ title: 'Guide', description: 'Read the overview.' }],
}
const usage = { nodeId: 'files', attemptId: 'map', status: 'completed' as const, inputTokens: 17 }
const handoff: WorkHandoff = {
  summary: 'Review documentation.',
  steps: [
    { focus: 'Read the guide.', status: 'completed', output: 'Guide reviewed.', attemptId: 'guide' },
    { focus: 'Read the release notes.', status: 'pending' },
  ],
}

function setup(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-legacy-run-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const open = () => new LibraryStore(profile)
  const store = open()
  const { id, projectId } = store.newCanvas(store.openProject(profile).project.id)
  const path = join(profile, 'canvases', id, 'canvas.json')
  const read = () => JSON.parse(readFileSync(path, 'utf8'))
  const graph = structuredClone(example)
  graph.nodes[0].modelSettings = { model: 'selected', effort: 'high' }
  graph.nodes[1].instruction = graph.nodes[2].instruction = 'Read the guide. Read the release notes.'
  graph.nodes[3].needs = [{ kind: 'source', producerIds: ['docs'], reason: 'Read the changes.' }]
  store.edit(id, graph)
  store.begin(id, 'run')
  const { dispatchId } = store.canvas(id).run!
  store.checkpoint(id, files, dispatchId, usage)

  function legacy(state: 'pending' | 'failed' | 'consumed') {
    const doc = read()
    // Old saves include settings in both graphs, sometimes with different values.
    doc.graph.nodes[0].restartApp = true
    doc.graph.nodes[1].restartApp = false
    doc.graph.nodes[2].peerRestart = true
    doc.run.graph.nodes[0].restartApp = true
    doc.run.graph.nodes[1].restartApp = true
    doc.run.graph.nodes[2].peerRestart = true
    doc.run.nodes[0].restartSteering = { state: 'requested', instruction: 'Restart Graphit.' }
    doc.run.appRestarts = [{
      canvasId: id, runId: doc.run.id, dispatchId, nodeId: 'files', attemptId: 'map', source: 'manual', state,
    }]
    writeFileSync(path, JSON.stringify(doc))
    writeFileSync(join(profile, 'app-restart.json'), JSON.stringify([{ canvasId: id, digest: 'obsolete' }]))
  }
  return { store, open, read, legacy, id, projectId, dispatchId }
}

test('reopening retires old launch settings without losing results, generated cards or linked work', t => {
  const { store, open, read, legacy, id, projectId } = setup(t)
  store.checkpoint(id, review)
  store.checkpoint(id, { nodeId: 'structure', status: 'completed', output: 'Inspected.' })
  store.checkpoint(id, { nodeId: 'overview', status: 'completed', output: 'Combined.' })
  store.interrupt(id)
  const expected = read()
  const consumer = store.newCanvas(projectId)
  const graph = structuredClone(example)
  graph.nodes[0].context = { references: [{ id }, { id, nodeId: 'docs' }] }
  store.edit(consumer.id, graph)
  store.begin(consumer.id, 'run')
  store.checkpoint(consumer.id, files)
  store.interrupt(consumer.id)
  store.setTabs([consumer.id], consumer.id)
  legacy('consumed')

  const restored = open()
  assert.deepEqual(read(), expected)
  assert.deepEqual(restored.canvas(id), expected)
  assert.deepEqual(restored.data.tabs, [consumer.id])
  assert.equal(restored.data.activeId, consumer.id)
  assert.deepEqual(restored.canvas(consumer.id).progress, [files])
  const changed = structuredClone(expected.graph)
  changed.nodes[1].instruction = 'Read only the release notes.'
  restored.edit(id, changed)
  const reopened = open()
  assert.deepEqual(reopened.canvas(id).progress.map(p => p.nodeId), ['files', 'structure'])
  assert.deepEqual(reopened.canvas(consumer.id).progress, [])
})

for (const state of ['pending', 'failed'] as const) {
  test('a ' + state + ' desktop request leaves Resume free to continue the saved handoff', t => {
    const { store, open, read, legacy, id, dispatchId } = setup(t)
    store.checkpoint(id, review)
    store.checkpoint(id, { nodeId: 'structure', status: 'running', handoff }, dispatchId,
      { nodeId: 'structure', attemptId: 'guide', status: 'completed' })
    store.interrupt(id)
    const expected = read()
    legacy(state)
    const restored = open()
    assert.deepEqual(restored.canvas(id), expected)
    restored.begin(id, 'resume')
    const resumed = restored.canvas(id)
    assert.equal(resumed.run?.id, expected.run.id)
    assert.notEqual(resumed.run?.dispatchId, dispatchId)
    const plan = prepareRun(resumed.graph, resumed.progress, 'resume')
    assert.deepEqual(plan.pending.map(n => n.id), ['structure', 'overview'])
    assert.deepEqual(plan.retained.find(p => p.nodeId === 'structure')?.handoff, handoff)
    assert.deepEqual(resumed.usageAttempts, expected.usageAttempts)
    restored.checkpoint(id, { nodeId: 'structure', status: 'completed', output: 'Inspected.' })
    restored.checkpoint(id, { nodeId: 'overview', status: 'completed', output: 'Combined.' })
    restored.interrupt(id)
    assert.equal(open().canvas(id).run?.status, 'completed')
  })
}

test('a failed launch no longer blocks an explicit Retry or broadens its scope', t => {
  const { store, open, legacy, id } = setup(t)
  store.checkpoint(id, review)
  store.interrupt(id)
  legacy('failed')
  const restored = open()
  restored.begin(id, { retry: 'docs' })
  restored.checkpoint(id, { nodeId: 'structure', status: 'completed', output: 'Not requested.' })
  const updated = { ...review, output: 'Revised.' }
  restored.checkpoint(id, updated)
  restored.interrupt(id)
  const retried = open().canvas(id)
  assert.deepEqual(retried.progress, [files, updated])
  assert.equal(retried.run?.status, 'completed')
})

for (const kind of ['node', 'handoff'] as const) {
  test('a late ' + kind + ' completion cannot resolve a pending decision or save a private reply', t => {
    const { store, id, open, legacy, dispatchId } = setup(t)
    const nodeId = 'docs', attemptId = 'guide'
    store.checkpoint(id, { nodeId, status: 'running' }, dispatchId)
    store.usage(id, { nodeId, attemptId, status: 'running' }, dispatchId)
    const decision = { id: 1, nodeId, attemptId, kind: 'input' as const }
    const privateInput = { ...decision, answer: 'private reply' }
    store.pendingDecision(id, dispatchId, privateInput)
    assert.equal(store.isActive(id, dispatchId), true)
    const completed = { nodeId, attemptId, status: 'completed' as const }
    assert.throws(() => store.usage(id, completed, dispatchId), /waiting for a decision/)
    const result: Progress = kind === 'node' ? review : { nodeId, status: 'running', handoff }
    assert.throws(() => store.checkpoint(id, result, dispatchId, completed), /waiting for a decision/)
    assert.deepEqual(store.canvas(id).run?.pendingDecisions, [decision])
    legacy('pending')
    const restored = open()
    const saved = restored.canvas(id)
    assert.deepEqual(saved.run?.pendingDecisions, [decision])
    assert.equal(saved.graph.nodes.some(n => n.additionOf === nodeId), false)
    assert.equal(saved.progress.find(p => p.nodeId === nodeId)?.handoff, undefined)
    assert.ok(prepareRun(saved.graph, saved.progress, 'resume').pending.some(n => n.id === nodeId))
    assert.doesNotMatch(JSON.stringify(restored.data), /private reply/)
  })
}

test('a superseded worker cannot finish its replacement or overwrite its result', t => {
  const { store, id, dispatchId, open } = setup(t)
  const first = { nodeId: 'docs', attemptId: 'first', status: 'running' as const }
  const next = { ...first, attemptId: 'replacement' }
  store.checkpoint(id, { nodeId: 'docs', status: 'running' }, dispatchId)
  store.usage(id, first, dispatchId)
  store.usage(id, next, dispatchId)
  store.checkpoint(id, review, dispatchId, { ...first, status: 'completed' })
  assert.equal(store.canvas(id).progress.at(-1)?.status, 'running')
  store.checkpoint(id, review, dispatchId, { ...next, status: 'completed' })
  store.usage(id, first, dispatchId)
  store.checkpoint(id, { nodeId: 'docs', status: 'failed' }, dispatchId, { ...first, status: 'failed' })
  assert.deepEqual(open().canvas(id).progress, [files, review])
})
