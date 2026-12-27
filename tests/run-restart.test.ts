// node_modules/.bin/esbuild tests/run-restart.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { appRestartAvailable, pendingAppRestarts, type AppRestartRequest } from '../src/run-state'
import { example, type Step } from '../src/shared'

const prompt = { instruction: 'Restart Graphit and continue.' }
const checked = { instruction: 'Read the guide.', restartApp: true }
const desktop = { path: 'checked/Graphit.exe', proof: 'built' }

function setup(t: TestContext, intent: Pick<Step, 'instruction' | 'restartApp'> = checked) {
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

function finish(store: LibraryStore, { nodeId, attemptId, canvasId, dispatchId }: AppRestartRequest) {
  const result = { nodeId, status: 'completed' as const, output: 'Reviewed.' }
  store.checkpoint(canvasId, result, dispatchId, { nodeId, attemptId, status: 'completed' })
  return result
}

function prepare(store: LibraryStore, ...requests: AppRestartRequest[]) {
  const token = store.prepareAppRestart(requests, desktop)
  assert.ok(token)
  return token
}

for (const intent of [checked, { ...prompt, restartApp: true }, { instruction: 'Do not restart Graphit.', restartApp: true }]) {
  test('checked completion authorizes one restart regardless of wording (' + intent.instruction + ')', t => {
    const { store, id, open } = setup(t, intent)
    assert.equal(appRestartAvailable(store.canvas(id).run!, 'docs'), true)
    const request = start(store, id)
    const { nodeId } = request
    assert.equal(store.prepareAppRestart([request], desktop), undefined)
    assert.deepEqual(pendingAppRestarts(store.canvas(id).run!), [])
    const result = finish(store, request)
    assert.deepEqual(pendingAppRestarts(store.canvas(id).run!), [request])
    assert.equal(appRestartAvailable(store.canvas(id).run!, nodeId), false)
    const token = prepare(store, request)
    const replacement = open()
    assert.equal(replacement.canvas(id).run?.appRestarts?.[0].state, 'pending')
    assert.deepEqual(replacement.takeAppRestart(token, desktop).map(c => c.id), [id])
    assert.deepEqual(replacement.takeAppRestart(token, desktop), [])
    const saved = open().canvas(id)
    assert.deepEqual(saved.run?.appRestarts, [{ ...request, state: 'consumed', source: 'manual' }])
    assert.deepEqual(saved.progress.find(p => p.nodeId === nodeId), result)
  })
}

test('Resume keeps the original checked task but cannot repeat its verified restart', t => {
  const { store, id, open } = setup(t)
  const request = start(store, id)
  finish(store, request)
  const token = prepare(store, request)
  const reopened = open()
  reopened.takeAppRestart(token, desktop)
  reopened.begin(id, 'resume')
  const run = reopened.canvas(id).run!
  assert.equal(run.id, request.runId)
  assert.notEqual(run.dispatchId, request.dispatchId)
  assert.equal(run.graph.nodes.find(n => n.id === 'docs')?.instruction, checked.instruction)
  assert.equal(appRestartAvailable(run, 'docs'), false)
  assert.equal(appRestartAvailable(run, 'structure'), true)
  assert.equal(reopened.prepareAppRestart([request], desktop), undefined)
  const fresh = open()
  fresh.begin(id, 'run')
  fresh.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Mapped again.' })
  const later = start(fresh, id, 'docs', 'fresh')
  assert.notEqual(later.runId, request.runId)
  finish(fresh, later)
  assert.deepEqual(pendingAppRestarts(fresh.canvas(id).run!), [later])
})

test('retrying the same node in the same run cannot repeat a verified restart', t => {
  const { store, id, open } = setup(t)
  const request = start(store, id)
  finish(store, request)
  const token = prepare(store, request)
  const reopened = open()
  reopened.takeAppRestart(token, desktop)
  reopened.begin(id, { retry: request.nodeId })
  const retry = start(reopened, id, request.nodeId, 'retry')
  assert.equal(retry.runId, request.runId)
  assert.notEqual(retry.dispatchId, request.dispatchId)
  assert.equal(appRestartAvailable(reopened.canvas(id).run!, retry.nodeId), false)
  finish(reopened, retry)
  assert.deepEqual(pendingAppRestarts(reopened.canvas(id).run!), [])
  assert.equal(reopened.prepareAppRestart([retry], desktop), undefined)
})

test('reopening rejects a foreign or malformed saved restart', t => {
  const { store, id, open, profile } = setup(t)
  finish(store, start(store, id))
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
  finish(store, request)
  store.takeAppRestart(prepare(store, request), desktop)

  const upstream = structuredClone(store.canvas(id).graph)
  upstream.nodes.find(n => n.id === 'files')!.instruction = 'Map only tracked files.'
  store.edit(id, upstream)
  const reopened = open()
  reopened.begin(id, 'resume')
  reopened.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Tracked files mapped.' })
  const repeated = start(reopened, id, 'docs', 'updated-input')
  finish(reopened, repeated)
  assert.deepEqual(pendingAppRestarts(reopened.canvas(id).run!), [])

  const revised = structuredClone(reopened.canvas(id).graph)
  revised.nodes.find(n => n.id === 'docs')!.instruction = 'Review the new settings. Restart Graphit.'
  reopened.edit(id, revised)
  const edited = open()
  edited.begin(id, 'resume')
  const updated = start(edited, id, 'docs', 'updated-request')
  finish(edited, updated)
  assert.deepEqual(pendingAppRestarts(edited.canvas(id).run!), [updated])
})

test('a checked task cannot restart from an unfinished handoff', t => {
  const { store, id, open } = setup(t, { instruction: 'Read the guide. Read the release notes.', restartApp: true })
  const request = start(store, id)
  const { nodeId, dispatchId, attemptId } = request
  const handoff = {
    summary: 'Review the documentation.', output: 'Found the documents.',
    steps: [
      { focus: 'Read the guide.', status: 'pending' as const },
      { focus: 'Read the release notes.', status: 'pending' as const },
    ],
  }
  store.checkpoint(id, { nodeId, status: 'running', handoff }, dispatchId, { nodeId, attemptId, status: 'completed' })
  assert.equal(store.prepareAppRestart([request], desktop), undefined)
  const reopened = open()
  reopened.begin(id, 'resume')
  const resumed = reopened.canvas(id)
  assert.deepEqual(resumed.progress.find(p => p.nodeId === nodeId)?.handoff, handoff)
  assert.equal(appRestartAvailable(resumed.run!, nodeId), true)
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
  for (const valid of [request, sibling, parallel]) finish(store, valid)
  for (const wrong of mismatches) assert.equal(store.prepareAppRestart([wrong, sibling, parallel], desktop), undefined)
  assert.equal(store.prepareAppRestart([request, parallel], desktop), undefined)
  assert.ok(prepare(store, request, sibling, parallel))
})

for (const [reason, intent] of [
  ['direct instruction', prompt],
  ['conditional instruction', { instruction: 'If needed, restart Graphit.' }],
  ['withdrawn instruction', { instruction: 'Restart Graphit. Actually, do not restart Graphit.' }],
  ['unchecked restart', { ...prompt, restartApp: false }],
] as const) {
  test(reason + ' blocks restart even when the sibling has manual approval', t => {
    const { store, id } = setup(t, intent)
    assert.equal(appRestartAvailable(store.canvas(id).run!, 'docs'), false)
    const request = start(store, id)
    finish(store, request)
    assert.deepEqual(pendingAppRestarts(store.canvas(id).run!), [])
    assert.equal(store.prepareAppRestart([request], desktop), undefined)
  })
}

test('an older worker attempt cannot finish or revoke its replacement’s restart', t => {
  const { store, id } = setup(t)
  const first = start(store, id)
  const next = start(store, id, 'docs', 'replacement')
  finish(store, first)
  assert.deepEqual(pendingAppRestarts(store.canvas(id).run!), [])
  finish(store, next)
  const { nodeId, attemptId, dispatchId } = first
  store.usage(id, { nodeId, attemptId, status: 'running' }, dispatchId)
  store.checkpoint(id, { nodeId, status: 'failed' }, dispatchId, { nodeId, attemptId, status: 'failed' })
  assert.deepEqual(pendingAppRestarts(store.canvas(id).run!), [next])
  assert.equal(store.prepareAppRestart([first], desktop), undefined)
})

for (const end of ['stop', 'failure', 'edit', 'reopen'] as const) {
  test(end + ' cancels an unfinished request and late callbacks cannot relaunch Graphit', t => {
    const { store, id, open } = setup(t)
    const request = start(store, id)
    const { nodeId, dispatchId, attemptId } = request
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
    finish(current, request)
    assert.equal(current.prepareAppRestart([request], desktop), undefined)
    assert.ok(!current.canvas(id).run?.appRestarts?.some(r => r.state === 'pending'))
    const recovered = open()
    recovered.begin(id, 'resume')
    finish(recovered, request)
    assert.equal(recovered.prepareAppRestart([request], desktop), undefined)
    assert.deepEqual(pendingAppRestarts(recovered.canvas(id).run!), [])
    if (end === 'edit') assert.equal(appRestartAvailable(recovered.canvas(id).run!, nodeId), false)
  })
}
