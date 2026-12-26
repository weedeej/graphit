// node_modules/.bin/esbuild tests/run-restart.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { appRestartAvailable, type AppRestartRequest } from '../src/run-state'
import { example, type Step } from '../src/shared'

const prompt = { instruction: 'Restart Graphit and continue.' }

function setup(t: TestContext, intent: Pick<Step, 'instruction' | 'restartApp'> = prompt) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-run-restart-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const open = () => new LibraryStore(profile, profile)
  const store = open()
  const id = store.data.activeId
  const graph = structuredClone(example)
  Object.assign(graph.nodes.find(n => n.id === 'docs')!, intent)
  graph.nodes.find(n => n.id === 'structure')!.restartApp = true
  function begin(canvasId: string) {
    store.edit(canvasId, graph)
    store.begin(canvasId, 'run')
    store.checkpoint(canvasId, { nodeId: 'files', status: 'completed', output: 'Mapped.' })
  }
  begin(id)
  return { store, id, open, begin, profile }
}

function start(store: LibraryStore, canvasId: string, nodeId = 'docs', attemptId = 'review'): AppRestartRequest {
  const { id: runId, dispatchId } = store.canvas(canvasId).run!
  store.checkpoint(canvasId, { nodeId, status: 'running' }, dispatchId)
  store.usage(canvasId, { nodeId, attemptId, status: 'running' }, dispatchId)
  return { canvasId, runId, dispatchId, nodeId, attemptId }
}

for (const [source, intent] of [
  ['prompt', prompt],
  ['manual', { instruction: 'Read the guide.', restartApp: true }],
  ['both', { ...prompt, restartApp: true }],
] as const) {
  test('a completed node can restart Graphit once (' + source + ')', t => {
    const { store, id, open } = setup(t, intent)
    assert.equal(appRestartAvailable(store.canvas(id).run!, 'docs'), true)
    const request = start(store, id)
    const { nodeId, attemptId, dispatchId } = request
    assert.equal(store.consumeAppRestart(request), false)
    assert.equal(store.requestAppRestart(request), true)
    assert.equal(store.requestAppRestart(request), false)
    assert.equal(appRestartAvailable(store.canvas(id).run!, nodeId), false)
    const result = { nodeId, status: 'completed' as const, output: 'Reviewed.' }
    store.checkpoint(id, result, dispatchId, { nodeId, attemptId, status: 'completed' })
    assert.equal(store.consumeAppRestart(request), true)
    assert.equal(store.consumeAppRestart(request), false)
    const saved = open().canvas(id)
    assert.deepEqual(saved.run?.appRestarts, [{ ...request, state: 'consumed', source }])
    assert.deepEqual(saved.progress.find(p => p.nodeId === nodeId), result)
  })
}

test('an interrupted node resumes with the original prompt but cannot repeat a consumed restart', t => {
  const { store, id, open } = setup(t)
  const request = start(store, id)
  assert.equal(store.requestAppRestart(request), true)
  assert.equal(store.consumeAppRestart(request), true)

  const reopened = open()
  reopened.begin(id, 'resume')
  const run = reopened.canvas(id).run!
  assert.equal(run.id, request.runId)
  assert.notEqual(run.dispatchId, request.dispatchId)
  assert.equal(run.graph.nodes.find(n => n.id === 'docs')?.instruction, prompt.instruction)
  assert.equal(appRestartAvailable(run, 'docs'), false)
  assert.equal(appRestartAvailable(run, 'structure'), true)
  const next = start(reopened, id, 'docs', 'resumed')
  assert.equal(reopened.requestAppRestart(next), false)
  assert.equal(reopened.consumeAppRestart(request), false)
  assert.equal(reopened.consumeAppRestart(next), false)

  const fresh = open()
  fresh.begin(id, 'run')
  fresh.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Mapped again.' })
  const later = start(fresh, id, 'docs', 'fresh')
  assert.notEqual(later.runId, request.runId)
  assert.equal(fresh.requestAppRestart(later), true)
})

test('retrying the same node in the same run cannot repeat a consumed restart', t => {
  const { store, id, open } = setup(t)
  const request = start(store, id)
  assert.equal(store.requestAppRestart(request), true)
  assert.equal(store.consumeAppRestart(request), true)
  const reopened = open()
  reopened.begin(id, { retry: request.nodeId })
  const retry = start(reopened, id, request.nodeId, 'retry')
  assert.equal(retry.runId, request.runId)
  assert.notEqual(retry.dispatchId, request.dispatchId)
  assert.equal(appRestartAvailable(reopened.canvas(id).run!, retry.nodeId), false)
  assert.equal(reopened.requestAppRestart(retry), false)
  assert.equal(reopened.consumeAppRestart(retry), false)
})

test('reopening rejects a foreign or malformed saved restart', t => {
  const { store, id, open, profile } = setup(t)
  assert.equal(store.requestAppRestart(start(store, id)), true)
  const saved = structuredClone(store.canvas(id))
  const other = store.newCanvas(saved.projectId)
  const [record] = saved.run!.appRestarts!
  for (const change of [{ canvasId: other.id }, { attemptId: '' }]) {
    saved.run!.appRestarts = [{ ...record, ...change }]
    writeFileSync(join(profile, 'canvases', id, 'canvas.json'), JSON.stringify(saved))
    assert.throws(open, /Invalid checkpoint/)
  }
})

test('changing the upstream task cannot renew a restart, but a new restart instruction can', t => {
  const { store, id, open } = setup(t)
  const request = start(store, id)
  assert.equal(store.requestAppRestart(request), true)
  assert.equal(store.consumeAppRestart(request), true)

  const upstream = structuredClone(store.canvas(id).graph)
  upstream.nodes.find(n => n.id === 'files')!.instruction = 'Map only tracked files.'
  store.edit(id, upstream)
  const reopened = open()
  reopened.begin(id, 'resume')
  reopened.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Tracked files mapped.' })
  const repeated = start(reopened, id, 'docs', 'updated-input')
  assert.equal(reopened.requestAppRestart(repeated), false)

  const revised = structuredClone(reopened.canvas(id).graph)
  revised.nodes.find(n => n.id === 'docs')!.instruction = 'Review the new settings. Restart Graphit.'
  reopened.edit(id, revised)
  const edited = open()
  edited.begin(id, 'resume')
  const updated = start(edited, id, 'docs', 'updated-request')
  assert.equal(edited.requestAppRestart(updated), true)
})

test('a completed turn can restart at a handoff and resume its unfinished node without a second restart', t => {
  const { store, id, open } = setup(t, { instruction: 'Read the guide. Read the release notes.', restartApp: true })
  const request = start(store, id)
  const { nodeId, dispatchId, attemptId } = request
  assert.equal(store.requestAppRestart(request), true)
  const handoff = {
    summary: 'Review the documentation.', output: 'Found the documents.',
    steps: [
      { focus: 'Read the guide.', status: 'pending' as const },
      { focus: 'Read the release notes.', status: 'pending' as const },
    ],
  }
  store.checkpoint(id, { nodeId, status: 'running', handoff }, dispatchId, { nodeId, attemptId, status: 'completed' })
  assert.equal(store.consumeAppRestart(request), true)
  const reopened = open()
  reopened.begin(id, 'resume')
  const resumed = reopened.canvas(id)
  assert.deepEqual(resumed.progress.find(p => p.nodeId === nodeId)?.handoff, handoff)
  assert.equal(appRestartAvailable(resumed.run!, nodeId), false)
})

test('a restart belongs to its canvas, run, dispatch, node and active attempt even across tabs', t => {
  const { store, id, begin } = setup(t)
  const request = start(store, id)
  const sibling = start(store, id, 'structure', 'inspect')
  const other = store.newCanvas(store.canvas(id).projectId)
  begin(other.id)
  const parallel = start(store, other.id)
  const mismatches = [
    { ...request, canvasId: parallel.canvasId },
    { ...request, runId: parallel.runId },
    { ...request, dispatchId: parallel.dispatchId },
    { ...request, nodeId: sibling.nodeId },
    { ...request, attemptId: sibling.attemptId },
  ]
  for (const wrong of mismatches) assert.equal(store.requestAppRestart(wrong), false)
  for (const valid of [request, sibling, parallel]) assert.equal(store.requestAppRestart(valid), true)
  for (const wrong of mismatches) assert.equal(store.consumeAppRestart(wrong), false)
  for (const valid of [request, sibling, parallel]) assert.equal(store.consumeAppRestart(valid), true)
})

for (const [reason, intent] of [
  ['conditional instruction', { instruction: 'If needed, restart Graphit.' }],
  ['withdrawn instruction', { instruction: 'Restart Graphit. Actually, do not restart Graphit.' }],
  ['unchecked restart', { ...prompt, restartApp: false }],
] as const) {
  test(reason + ' blocks restart even when the sibling has manual approval', t => {
    const { store, id } = setup(t, intent)
    assert.equal(appRestartAvailable(store.canvas(id).run!, 'docs'), false)
    const request = start(store, id)
    assert.equal(store.requestAppRestart(request), false)
    assert.equal(store.consumeAppRestart(request), false)
  })
}

test('a newer worker attempt supersedes its predecessor’s pending restart', t => {
  const { store, id } = setup(t)
  const first = start(store, id)
  assert.equal(store.requestAppRestart(first), true)
  const next = start(store, id, 'docs', 'replacement')
  assert.equal(store.consumeAppRestart(first), false)
  assert.equal(store.requestAppRestart(first), false)
  assert.equal(store.requestAppRestart(next), true)
  const { nodeId, attemptId, dispatchId } = first
  store.usage(id, { nodeId, attemptId, status: 'running' }, dispatchId)
  store.checkpoint(id, { nodeId, status: 'failed' }, dispatchId, { nodeId, attemptId, status: 'failed' })
  assert.equal(store.consumeAppRestart(next), true)
})

for (const end of ['stop', 'failure', 'edit', 'reopen'] as const) {
  test(end + ' cancels a pending restart and late callbacks cannot relaunch Graphit', t => {
    const { store, id, open } = setup(t)
    const request = start(store, id)
    const { nodeId, dispatchId, attemptId } = request
    assert.equal(store.requestAppRestart(request), true)
    if (end === 'stop') store.stop(id, dispatchId)
    if (end === 'failure') {
      store.checkpoint(id, { nodeId, status: 'failed' }, dispatchId, { nodeId, attemptId, status: 'failed' })
    }
    if (end === 'edit') {
      const graph = structuredClone(store.canvas(id).graph)
      graph.nodes.find(n => n.id === nodeId)!.restartApp = false
      store.edit(id, graph)
    }
    const current = end === 'reopen' ? open() : store
    assert.equal(current.consumeAppRestart(request), false)
    assert.equal(current.requestAppRestart(request), false)
    assert.ok(!current.canvas(id).run?.appRestarts?.some(r => r.state === 'pending'))
    const recovered = open()
    recovered.begin(id, 'resume')
    assert.equal(recovered.consumeAppRestart(request), false)
    assert.equal(recovered.requestAppRestart(request), false)
    if (end === 'edit') assert.equal(appRestartAvailable(recovered.canvas(id).run!, nodeId), false)
  })
}
