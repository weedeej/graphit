// node_modules/.bin/esbuild tests/app-continuation.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { prepareRun } from '../src/plan'
import { appRestartAvailable, canContinueAppRestart, type AppRestartRequest } from '../src/run-state'
import { example, type Progress, type WorkHandoff } from '../src/shared'

function setup(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-continuation-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const folder = mkdtempSync(join(profile, 'project-'))
  const open = () => new LibraryStore(profile, folder)
  const store = open()
  const { id, projectId } = store.canvas(store.data.activeId)
  return { store, open, id, projectId, folder, profile }
}

const files: Progress = { nodeId: 'files', status: 'completed', output: 'Mapped.' }
const review: Progress = {
  nodeId: 'docs', status: 'completed', output: 'Reviewed.',
  additions: [{ title: 'Guide', description: 'Read the overview.' }],
}
const retry = { retry: 'docs' }

function begin(store: LibraryStore, id: string, options: { retry?: boolean; reference?: string } = {}) {
  const graph = structuredClone(example)
  const docs = graph.nodes.find(n => n.id === 'docs')!
  if (options.retry) {
    docs.instruction = 'Read the guide. Read the release notes.'
    docs.restartApp = true
  } else docs.instruction = 'Restart Graphit and continue.'
  if (options.reference) docs.context = { references: [{ id: options.reference, nodeId: 'files' }] }
  graph.nodes.find(n => n.id === 'structure')!.restartApp = true
  store.edit(id, graph)
  store.begin(id, 'run')
  store.checkpoint(id, files)
  if (options.retry) {
    store.checkpoint(id, { nodeId: 'docs', status: 'failed' })
    store.begin(id, retry)
  }
  const { id: runId, dispatchId } = store.canvas(id).run!
  const request = { canvasId: id, runId, dispatchId, nodeId: 'docs', attemptId: 'review' }
  store.checkpoint(id, { nodeId: 'docs', status: 'running' }, dispatchId)
  store.usage(id, { nodeId: 'docs', attemptId: 'review', status: 'running' }, dispatchId)
  assert.equal(store.requestAppRestart(request), true)
  return request
}

function finish(store: LibraryStore, request: AppRestartRequest, result: Progress = review) {
  const { canvasId, dispatchId, nodeId, attemptId } = request
  store.checkpoint(canvasId, result, dispatchId, { nodeId, attemptId, status: 'completed' })
}

function prepare(store: LibraryStore, ...requests: AppRestartRequest[]) {
  const token = store.prepareAppRestart(requests)
  assert.ok(token)
  return token
}

test('a launch restores the requesting project and closed tab once, keeping completed work and generated cards', t => {
  const { store, id, projectId, profile, open } = setup(t)
  const request = begin(store, id)
  const other = store.openProject(mkdtempSync(join(profile, 'other-'))).canvas
  store.setTabs([other.id], other.id)
  finish(store, request)
  assert.equal(store.prepareAppRestart([{ ...request, dispatchId: 'older' }]), undefined)
  const token = prepare(store, request)
  assert.equal(store.isActive(id, request.dispatchId), false)
  assert.equal(store.prepareAppRestart([request]), undefined)

  const restored = open()
  const targets = restored.takeAppRestart(token)
  assert.deepEqual(targets.map(doc => doc.id), [id])
  const [target] = targets
  assert.equal(target.projectId, projectId)
  assert.equal(target.run?.folder, restored.workspace(id))
  assert.equal(restored.data.activeId, id)
  assert.deepEqual(new Set(restored.data.tabs), new Set([id, other.id]))
  assert.equal(canContinueAppRestart(target), true)
  assert.deepEqual(restored.takeAppRestart(token), [])

  restored.begin(id, 'resume')
  const resumed = restored.canvas(id)
  assert.equal(resumed.run?.id, request.runId)
  assert.notEqual(resumed.run?.dispatchId, request.dispatchId)
  assert.equal(appRestartAvailable(resumed.run!, 'docs'), false)
  restored.checkpoint(id, { nodeId: 'structure', status: 'completed', output: 'Late.' }, request.dispatchId)
  assert.deepEqual(resumed.progress, [files, review])
  assert.deepEqual(resumed.graph.nodes.filter(n => n.additionOf === 'docs').map(n => n.title), ['Guide'])
  assert.deepEqual(open().takeAppRestart(token), [])
})

function reviewHandoff(attemptId: string): WorkHandoff {
  return {
    summary: 'Review documentation.',
    steps: [
      { focus: 'Read the guide.', status: 'completed', output: 'Guide reviewed.', attemptId },
      { focus: 'Read the release notes.', status: 'pending' },
    ],
  }
}

test('a checkbox restart mid-retry keeps completed handoff steps and schedules only the retry target', t => {
  const { store, id, open } = setup(t)
  const request = begin(store, id, { retry: true })
  const handoff = reviewHandoff(request.attemptId)
  finish(store, request, { nodeId: 'docs', status: 'running', handoff })
  const token = prepare(store, request)
  const restored = open()
  const [target] = restored.takeAppRestart(token)
  assert.deepEqual(target.run?.mode, retry)
  restored.begin(id, target.run!.mode, target.run!.preferences, true)
  const resumed = restored.canvas(id)
  assert.equal(resumed.run?.id, request.runId)
  assert.equal(appRestartAvailable(resumed.run!, 'docs'), false)
  assert.deepEqual(resumed.progress.find(p => p.nodeId === 'docs')?.handoff, handoff)
  const plan = prepareRun(resumed.graph, resumed.progress, resumed.run!.mode, true)
  assert.deepEqual(plan.pending.map(n => n.id), ['docs'])
  assert.deepEqual(plan.retained.find(p => p.nodeId === 'docs')?.handoff, handoff)
  const next = { ...request, dispatchId: resumed.run!.dispatchId, attemptId: 'notes' }
  restored.usage(id, { nodeId: next.nodeId, attemptId: next.attemptId, status: 'running' }, next.dispatchId)
  assert.equal(resumed.usageAttempts?.at(-1)?.attemptId, next.attemptId)
  assert.equal(restored.requestAppRestart(next), false)
})

test('only confirmed developer steering on the same dispatch can authorize a restart', t => {
  const { store, id, open } = setup(t)
  store.begin(id, 'run')
  const { id: runId, dispatchId } = store.canvas(id).run!
  const nodeId = 'files', attemptId = 'map'
  const request = { canvasId: id, runId, dispatchId, nodeId, attemptId }
  const steering = { instruction: 'Restart Graphit.', state: 'requested' as const }
  const event = { nodeId, kind: 'steer' as const, text: steering.instruction }
  store.checkpoint(id, { nodeId, status: 'running' }, dispatchId)
  store.usage(id, { nodeId, attemptId, status: 'running' }, dispatchId)
  store.activity(id, { ...event, id: 'peer', sender: 'docs' }, dispatchId)
  assert.equal(store.steerAppRestart(id, dispatchId, nodeId, steering), false)
  assert.equal(store.requestAppRestart(request), false)
  store.activity(id, { ...event, id: 'developer' }, dispatchId)
  assert.equal(store.steerAppRestart(id, 'old', nodeId, steering), false)
  assert.equal(store.steerAppRestart(id, dispatchId, nodeId, steering), true)
  assert.equal(store.requestAppRestart(request), true)
  finish(store, request, files)
  const token = prepare(store, request)
  const restored = open()
  assert.deepEqual(restored.takeAppRestart(token).map(doc => doc.id), [id])
  restored.begin(id, 'resume')
  assert.deepEqual(restored.canvas(id).progress, [files])
})

test('a finished retry reopens its tab without starting the remaining graph or an unrelated canvas', t => {
  const { store, id, projectId, open } = setup(t)
  const proposal = store.proposeCanvas(projectId, {
    title: 'Proposal', nodes: [{ id: 'task', title: 'Proposed', instruction: 'Restart Graphit.' }], edges: [],
  })
  for (const status of ['failed', 'stopped', 'interrupted'] as const) {
    const other = store.newCanvas(projectId)
    store.edit(other.id, structuredClone(example))
    store.begin(other.id, 'run')
    if (status === 'failed') store.checkpoint(other.id, { nodeId: 'files', status })
    if (status === 'stopped') store.stop(other.id)
    else store.interrupt(other.id)
    assert.equal(other.run?.status, status)
  }
  const request = begin(store, id, { retry: true })
  finish(store, request)
  const token = prepare(store, request)
  const restored = open()
  assert.deepEqual(restored.takeAppRestart(token), [])
  assert.equal(restored.data.activeId, id)
  assert.equal(restored.canvas(id).run?.status, 'completed')
  assert.equal(restored.canvas(proposal.id).run, undefined)
  assert.deepEqual(restored.canvas(id).progress, [files, review])
})

test('coordinated requests wait for other workers and yield one continuation per eligible canvas', t => {
  const { store, id, projectId, open } = setup(t)
  const first = begin(store, id)
  const other = store.newCanvas(projectId)
  const second = begin(store, other.id)
  finish(store, first)
  assert.equal(store.prepareAppRestart([first]), undefined)
  assert.equal(store.prepareAppRestart([first, second]), undefined)
  assert.equal(store.isActive(other.id, second.dispatchId), true)
  finish(store, second)
  const sibling = { ...first, nodeId: 'structure', attemptId: 'inspect' }
  store.checkpoint(id, { nodeId: sibling.nodeId, status: 'running' }, first.dispatchId)
  store.usage(id, { nodeId: sibling.nodeId, attemptId: sibling.attemptId, status: 'running' }, first.dispatchId)
  assert.equal(store.requestAppRestart(sibling), true)
  finish(store, sibling, { nodeId: sibling.nodeId, status: 'completed', output: 'Inspected.' })
  const token = prepare(store, first, sibling, second)
  const restored = open()
  assert.deepEqual(restored.takeAppRestart(token).map(c => c.id).sort(), [id, other.id].sort())
  assert.deepEqual(open().takeAppRestart(token), [])
})

for (const status of ['running', 'failed'] as const) {
  test('a ' + status + ' sibling without a saved handoff prevents an automatic relaunch', t => {
    const { store, id, open } = setup(t)
    const request = begin(store, id)
    finish(store, request)
    store.checkpoint(id, { nodeId: 'structure', status }, request.dispatchId)
    assert.equal(store.prepareAppRestart([request]), undefined)
    assert.equal(store.isActive(id, request.dispatchId), true)
    const recovered = open()
    assert.deepEqual(recovered.takeAppRestart(), [])
    recovered.begin(id, 'resume')
    assert.deepEqual(recovered.canvas(id).progress, [files, review])
  })
}

for (const kind of ['node', 'handoff'] as const) {
  test('a late ' + kind + ' completion cannot resolve a pending decision, authorize restart or save a private reply', t => {
    const { store, id, open } = setup(t)
    const request = begin(store, id, { retry: kind === 'handoff' })
    const { dispatchId, nodeId, attemptId } = request
    const decision = { id: 1, nodeId, attemptId, kind: 'input' as const }
    const privateInput = { ...decision, answer: 'private reply' }
    store.pendingDecision(id, dispatchId, privateInput)
    assert.equal(store.prepareAppRestart([request]), undefined)
    assert.equal(store.isActive(id, dispatchId), true)
    const usage = { nodeId, attemptId, status: 'completed' as const }
    assert.throws(() => store.usage(id, usage, dispatchId), /waiting for a decision/)
    const result: Progress = kind === 'node' ? review : { nodeId, status: 'running', handoff: reviewHandoff(attemptId) }
    assert.throws(() => finish(store, request, result), /waiting for a decision/)
    assert.equal(store.prepareAppRestart([request]), undefined)
    assert.deepEqual(store.canvas(id).run?.pendingDecisions, [decision])
    const restored = open()
    assert.deepEqual(restored.takeAppRestart(), [])
    const saved = restored.canvas(id)
    assert.deepEqual(saved.run?.pendingDecisions, [decision])
    assert.equal(saved.graph.nodes.some(n => n.additionOf === nodeId), false)
    assert.equal(saved.progress.find(p => p.nodeId === nodeId)?.handoff, undefined)
    assert.ok(prepareRun(saved.graph, saved.progress, 'resume').pending.some(n => n.id === nodeId))
    assert.doesNotMatch(JSON.stringify(restored.data), /private reply/)
  })
}

test('a failed desktop relaunch survives reopen without repeating the request on Resume', t => {
  const { store, id, open } = setup(t)
  const request = begin(store, id)
  finish(store, request)
  const token = prepare(store, request)
  store.cancelAppRestart()
  store.failAppRestart(id, request.dispatchId)

  const restored = open()
  assert.deepEqual(restored.takeAppRestart(token), [])
  const target = restored.canvas(id)
  assert.equal(canContinueAppRestart(target), false)
  assert.equal(target.run?.appRestarts?.[0].relaunchFailed, true)
  restored.begin(id, 'resume')
  assert.equal(appRestartAvailable(target.run!, request.nodeId), false)
  assert.equal(target.run?.appRestarts?.[0].relaunchFailed, true)
  assert.deepEqual(target.progress, [files, review])
})

for (const reason of ['ordinary launch', 'wrong token', 'cancelled relaunch', 'missing folder'] as const) {
  test(reason + ' cannot replay an authorization and keeps the checkpoint for manual Resume', t => {
    const { store, id, open, folder } = setup(t)
    const request = begin(store, id)
    finish(store, request)
    const token = prepare(store, request)
    if (reason === 'cancelled relaunch') store.cancelAppRestart()
    if (reason === 'missing folder') renameSync(folder, folder + '-moved')
    const supplied = reason === 'ordinary launch' ? undefined : reason === 'wrong token' ? 'unrelated' : token
    assert.deepEqual(open().takeAppRestart(supplied), [])
    if (reason === 'missing folder') renameSync(folder + '-moved', folder)
    const recovered = open()
    assert.deepEqual(recovered.takeAppRestart(token), [])
    recovered.begin(id, 'resume')
    assert.deepEqual(recovered.canvas(id).progress, [files, review])
    assert.equal(recovered.canvas(id).run?.id, request.runId)
  })
}

for (const change of ['new task', 'edited task', 'changed reference', 'completed canvas'] as const) {
  test(change + ' after shutdown invalidates only the affected continuation', t => {
    const { store, id, projectId, open } = setup(t)
    const source = store.newCanvas(projectId)
    store.edit(source.id, structuredClone(example))
    const request = begin(store, id, { reference: source.id })
    const other = store.newCanvas(projectId)
    const second = begin(store, other.id)
    finish(store, request)
    finish(store, second)
    const token = prepare(store, request, second)
    const graph = structuredClone(store.canvas(id).graph)
    if (change === 'new task') {
      graph.nodes.push({ id: 'new', title: 'New', instruction: 'Update the guide.', x: 0, y: 0 })
      graph.edges.push({ source: 'docs', target: 'new' })
      store.edit(id, graph)
    } else if (change === 'edited task') {
      graph.nodes.find(n => n.id === 'structure')!.instruction = 'Change this task.'
      store.edit(id, graph)
    } else if (change === 'changed reference') {
      const changed = structuredClone(source.graph)
      changed.nodes.find(n => n.id === 'files')!.instruction = 'List tracked files.'
      store.edit(source.id, changed)
    } else store.setCanvasCompleted(id, true)
    const restored = open()
    assert.deepEqual(restored.takeAppRestart(token).map(doc => doc.id), [other.id])
    assert.equal(restored.isActive(id, request.dispatchId), false)
    assert.deepEqual(open().takeAppRestart(token), [])
  })
}
