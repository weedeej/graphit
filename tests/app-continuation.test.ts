// node_modules/.bin/esbuild tests/app-continuation.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { prepareRun } from '../src/plan'
import { appRestartAvailable, canContinueAppRestart, pendingAppRestarts, type AppRestartRequest } from '../src/run-state'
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

const desktop = { path: 'verified/Graphit.exe', proof: 'verified-build' }
const files: Progress = { nodeId: 'files', status: 'completed', output: 'Mapped.' }
const review: Progress = {
  nodeId: 'docs', status: 'completed', output: 'Reviewed.',
  additions: [{ title: 'Guide', description: 'Read the overview.' }],
}
const retry = { retry: 'docs' }

function begin(store: LibraryStore, id: string, options: { retry?: boolean; reference?: string } = {}) {
  const graph = structuredClone(example)
  const docs = graph.nodes.find(n => n.id === 'docs')!
  docs.restartApp = true
  docs.instruction = options.retry ? 'Read the guide. Read the release notes.' : 'Read the guide.'
  graph.nodes.find(n => n.id === 'structure')!.instruction = 'Read the guide. Read the release notes.'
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
  return request
}

function finish(store: LibraryStore, request: AppRestartRequest, result: Progress = review) {
  const { canvasId, dispatchId, nodeId, attemptId } = request
  store.checkpoint(canvasId, result, dispatchId, { nodeId, attemptId, status: 'completed' })
}

function prepare(store: LibraryStore, ...requests: AppRestartRequest[]) {
  const token = store.prepareAppRestart(requests, desktop)
  assert.ok(token)
  return token
}

for (const scenario of ['manual', 'both', 'prompt', 'steering', 'missing bridge'] as const) {
  test('the previous launcher requires a checked original checkpoint (' + scenario + ')', t => {
    const source = scenario === 'missing bridge' ? 'manual' : scenario
    const { store, id, profile, open } = setup(t)
    const request = begin(store, id)
    finish(store, request)
    store.interrupt(id)
    const original = structuredClone(store.canvas(id))
    const checked = source === 'manual' || source === 'both'
    Object.assign(original.run!, { preferences: [{ text: 'guide', settings: { model: 'routed' } }] })
    for (const graph of [original.graph, original.run!.graph]) {
      const task = graph.nodes.find(node => node.id === request.nodeId)!
      Object.assign(task, { writeScope: 'legacy', modelSettings: { model: 'routed' }, inheritedModelSettings: null })
      if (!checked) delete task.restartApp
      if (source === 'prompt' || source === 'both') task.instruction = 'Restart Graphit.'
    }
    if (source === 'steering') {
      const steering = { state: 'requested', instruction: 'Restart Graphit.' }
      Object.assign(original.run!.nodes.find(node => node.nodeId === request.nodeId)!, { restartSteering: steering })
      original.activity.push({ id: 'message', kind: 'steer', text: steering.instruction, nodeId: request.nodeId })
    }
    Object.assign(original.run!.appRestarts![0], { source, state: 'consumed' })
    // 0.1.28 signs the project, original canvas and reference keys for the
    // scheduled tasks. This example has no cross-canvas references.
    const token = 'old-launch'
    const references = example.nodes.map(() => null)
    const digest = createHmac('sha256', token)
      .update(JSON.stringify([store.project(original.projectId), original, references])).digest('hex')
    writeFileSync(join(profile, 'canvases', id, 'canvas.json'), JSON.stringify(original))
    writeFileSync(join(profile, 'app-restart.json'), JSON.stringify([{ canvasId: id, digest }]))
    const bridge = open()
    if (scenario === 'missing bridge') {
      assert.deepEqual(bridge.takeAppRestart(token), [])
      assert.equal(open().canvas(id).run?.appRestarts?.[0].state, 'failed')
      assert.deepEqual(open().takeAppRestart(token, desktop), [])
      return
    }
    assert.equal(bridge.legacyAppRestart('wrong'), false)
    assert.deepEqual(pendingAppRestarts(bridge.canvas(id).run!), [])
    assert.equal(bridge.legacyAppRestart(token), checked)
    assert.equal(bridge.bindLegacyAppRestart(token, desktop), checked)
    const restored = open()
    assert.deepEqual(restored.takeAppRestart(token, desktop).map(doc => doc.id), checked ? [id] : [])
    assert.deepEqual(open().takeAppRestart(token, desktop), [])
    assert.deepEqual(restored.canvas(id).progress, [files, review])
    assert.doesNotMatch(JSON.stringify(restored.canvas(id)), /restartSteering|routed/)
  })
}

for (const changed of [false, true]) {
  test('a signed restart with old rules ' + (changed ? 'rejects modified data' : 'resumes with original settings'), t => {
    const { store, id, open, profile } = setup(t)
    const request = begin(store, id)
    finish(store, request)
    const canvas = store.canvas(id)
    const original = { model: 'chosen', effort: 'high' }
    const rule = { text: 'guide', settings: { model: 'routed' } }
    Object.assign(canvas.run!, { preferences: [rule] })
    for (const graph of [canvas.graph, canvas.run!.graph]) {
      const task = graph.nodes.find(node => node.id === 'structure')!
      task.modelSettings = rule.settings
      task.inheritedModelSettings = original
    }
    const token = prepare(store, request)
    if (changed) {
      // A change to even a discarded field must still invalidate the signature.
      rule.text = 'changed'
      writeFileSync(join(profile, 'canvases', id, 'canvas.json'), JSON.stringify(canvas))
    }
    const restored = open()
    assert.deepEqual(restored.takeAppRestart(token, desktop).map(doc => doc.id), changed ? [] : [id])
    const recovered = open().canvas(id)
    assert.equal(recovered.run?.appRestarts?.[0].state, changed ? 'failed' : 'consumed')
    assert.deepEqual(recovered.progress, [files, review])
    for (const graph of [recovered.graph, recovered.run!.graph]) {
      assert.deepEqual(graph.nodes.find(node => node.id === 'structure')?.modelSettings, original)
    }
    assert.equal('preferences' in recovered.run!, false)
  })
}

test('a failed restart on an older dispatch migrates without losing the canvas', t => {
  const { store, id, profile, open } = setup(t)
  const request = begin(store, id)
  finish(store, request)
  store.interrupt(id)
  const original = structuredClone(store.canvas(id))
  Object.assign(original.run!.appRestarts![0], { state: 'consumed', relaunchFailed: true })
  Object.assign(original.run!, { mode: 'resume', dispatchId: 'later' })
  writeFileSync(join(profile, 'canvases', id, 'canvas.json'), JSON.stringify(original))
  const restored = open().canvas(id)
  assert.deepEqual(restored.progress, [files, review])
  assert.equal(restored.run?.appRestarts?.[0].state, 'failed')
})

test('a launch restores the requesting project and closed tab once, keeping completed work and generated cards', t => {
  const { store, id, projectId, profile, open } = setup(t)
  const request = begin(store, id)
  const other = store.openProject(mkdtempSync(join(profile, 'other-'))).canvas
  store.setTabs([other.id], other.id)
  finish(store, request)
  assert.equal(store.prepareAppRestart([{ ...request, dispatchId: 'older' }], desktop), undefined)
  const token = prepare(store, request)
  assert.equal(store.isActive(id, request.dispatchId), false)
  assert.equal(store.prepareAppRestart([request], desktop), undefined)

  const restored = open()
  const targets = restored.takeAppRestart(token, desktop)
  assert.deepEqual(targets.map(doc => doc.id), [id])
  const [target] = targets
  assert.equal(target.projectId, projectId)
  assert.equal(target.run?.folder, restored.workspace(id))
  assert.equal(restored.data.activeId, id)
  assert.deepEqual(new Set(restored.data.tabs), new Set([id, other.id]))
  assert.equal(canContinueAppRestart(target), true)
  assert.deepEqual(restored.takeAppRestart(token, desktop), [])

  restored.begin(id, 'resume')
  const resumed = restored.canvas(id)
  assert.equal(resumed.run?.id, request.runId)
  assert.notEqual(resumed.run?.dispatchId, request.dispatchId)
  assert.equal(appRestartAvailable(resumed.run!, 'docs'), false)
  restored.checkpoint(id, { nodeId: 'structure', status: 'completed', output: 'Late.' }, request.dispatchId)
  assert.deepEqual(resumed.progress, [files, review])
  assert.deepEqual(resumed.graph.nodes.filter(n => n.additionOf === 'docs').map(n => n.title), ['Guide'])
  assert.deepEqual(open().takeAppRestart(token, desktop), [])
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

test('a checked node waits for every handoff step, while a sibling can resume from a saved handoff', t => {
  const { store, id, open } = setup(t)
  const request = begin(store, id)
  const sibling = { ...request, nodeId: 'structure', attemptId: 'inspect' }
  const handoff = reviewHandoff(sibling.attemptId)
  store.checkpoint(id, { nodeId: sibling.nodeId, status: 'running' }, sibling.dispatchId)
  store.usage(id, { nodeId: sibling.nodeId, attemptId: sibling.attemptId, status: 'running' }, sibling.dispatchId)
  finish(store, sibling, { nodeId: sibling.nodeId, status: 'running', handoff })
  assert.deepEqual(pendingAppRestarts(store.canvas(id).run!), [])
  assert.equal(store.prepareAppRestart([sibling], desktop), undefined)
  finish(store, request)
  const token = prepare(store, request)
  const restored = open()
  const [target] = restored.takeAppRestart(token, desktop)
  assert.equal(target.run?.mode, 'run')
  restored.begin(id, 'resume')
  const resumed = restored.canvas(id)
  assert.equal(resumed.run?.id, request.runId)
  assert.equal(appRestartAvailable(resumed.run!, 'docs'), false)
  assert.equal(appRestartAvailable(resumed.run!, 'structure'), true)
  const plan = prepareRun(resumed.graph, resumed.progress, 'resume')
  assert.deepEqual(plan.pending.map(n => n.id), ['structure', 'overview'])
  assert.deepEqual(plan.retained.find(p => p.nodeId === 'structure')?.handoff, handoff)
})

test('neither confirmed developer nor peer steering can authorize an unchecked restart', t => {
  const { store, id, open } = setup(t)
  store.begin(id, 'run')
  const { id: runId, dispatchId } = store.canvas(id).run!
  const nodeId = 'files', attemptId = 'map'
  const request = { canvasId: id, runId, dispatchId, nodeId, attemptId }
  const event = { nodeId, kind: 'steer' as const, text: 'Restart Graphit.' }
  store.checkpoint(id, { nodeId, status: 'running' }, dispatchId)
  store.usage(id, { nodeId, attemptId, status: 'running' }, dispatchId)
  store.activity(id, { ...event, id: 'peer', sender: 'docs' }, dispatchId)
  store.activity(id, { ...event, id: 'developer' }, dispatchId)
  finish(store, request, files)
  assert.equal(store.prepareAppRestart([request], desktop), undefined)
  const restored = open()
  assert.deepEqual(pendingAppRestarts(restored.canvas(id).run!), [])
  assert.deepEqual(restored.takeAppRestart(), [])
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
  assert.deepEqual(restored.takeAppRestart(token, desktop), [])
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
  assert.equal(store.prepareAppRestart([first], desktop), undefined)
  assert.equal(store.prepareAppRestart([first, second], desktop), undefined)
  assert.equal(store.isActive(other.id, second.dispatchId), true)
  finish(store, second)
  const sibling = { ...first, nodeId: 'structure', attemptId: 'inspect' }
  store.checkpoint(id, { nodeId: sibling.nodeId, status: 'running' }, first.dispatchId)
  store.usage(id, { nodeId: sibling.nodeId, attemptId: sibling.attemptId, status: 'running' }, first.dispatchId)
  finish(store, sibling, { nodeId: sibling.nodeId, status: 'completed', output: 'Inspected.' })
  const token = prepare(store, first, sibling, second)
  const restored = open()
  assert.deepEqual(restored.takeAppRestart(token, desktop).map(c => c.id).sort(), [id, other.id].sort())
  assert.deepEqual(open().takeAppRestart(token, desktop), [])
})

test('Stop during launch invalidates permission but keeps the saved task result', t => {
  const { store, id, open } = setup(t)
  const request = begin(store, id)
  finish(store, request)
  const token = prepare(store, request)
  store.stop(id, request.dispatchId)
  const restored = open()
  assert.deepEqual(restored.takeAppRestart(token, desktop), [])
  assert.equal(restored.canvas(id).run?.status, 'stopped')
  assert.deepEqual(restored.canvas(id).progress, [files, review])
  assert.deepEqual(pendingAppRestarts(restored.canvas(id).run!), [])
})

test('explicit recovery can rebuild for a checked completion with a partially failed sibling', t => {
  const { store, id, open } = setup(t)
  const request = begin(store, id)
  finish(store, request)
  const nodeId = 'structure'
  const handoff = reviewHandoff('guide')
  handoff.steps[1].status = 'failed'
  store.checkpoint(id, { nodeId, status: 'failed', handoff }, request.dispatchId,
    { nodeId, attemptId: 'notes', status: 'failed' })
  assert.equal(store.prepareAppRestart([request], desktop), undefined)
  store.failAppRestart(id, request.dispatchId)
  const recovery = open()
  recovery.begin(id, 'resume')
  const token = prepare(recovery, ...pendingAppRestarts(recovery.canvas(id).run!))
  const [target] = open().takeAppRestart(token, desktop)
  assert.deepEqual(target.progress.find(p => p.nodeId === nodeId)?.handoff, handoff)
  assert.deepEqual(target.progress.find(p => p.nodeId === 'docs'), review)
})

for (const status of ['running', 'failed'] as const) {
  test('a ' + status + ' sibling without a saved handoff prevents an automatic relaunch', t => {
    const { store, id, open } = setup(t)
    const request = begin(store, id)
    finish(store, request)
    store.checkpoint(id, { nodeId: 'structure', status }, request.dispatchId)
    assert.equal(store.prepareAppRestart([request], desktop), undefined)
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
    assert.equal(store.prepareAppRestart([request], desktop), undefined)
    assert.equal(store.isActive(id, dispatchId), true)
    const usage = { nodeId, attemptId, status: 'completed' as const }
    assert.throws(() => store.usage(id, usage, dispatchId), /waiting for a decision/)
    const result: Progress = kind === 'node' ? review : { nodeId, status: 'running', handoff: reviewHandoff(attemptId) }
    assert.throws(() => finish(store, request, result), /waiting for a decision/)
    assert.equal(store.prepareAppRestart([request], desktop), undefined)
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

for (const retry of [false, true]) {
  test('Resume retries a failed desktop launch before dispatching any tasks' + (retry ? ' after a single-node Retry' : ''), t => {
    const { store, id, open } = setup(t)
    const request = begin(store, id, { retry })
    finish(store, request)
    const token = prepare(store, request)
    store.cancelAppRestart()
    const restored = open()
    assert.deepEqual(restored.takeAppRestart(token, desktop), [])
    const target = restored.canvas(id)
    assert.equal(canContinueAppRestart(target), false)
    assert.equal(target.run?.appRestarts?.[0].state, 'failed')
    assert.throws(() => restored.begin(id, { retry: request.nodeId }), /Resume/)
    restored.begin(id, 'resume')
    assert.equal(appRestartAvailable(target.run!, request.nodeId), false)
    assert.equal(target.run?.appRestarts?.[0].state, 'pending')
    assert.deepEqual(target.progress, [files, review])
    const [again] = pendingAppRestarts(target.run!)
    assert.notEqual(again.dispatchId, request.dispatchId)
    assert.equal(again.attemptId, request.attemptId)
    const updated = prepare(restored, again)
    const replacement = open()
    assert.deepEqual(replacement.takeAppRestart(updated, desktop).map(doc => doc.id), retry ? [] : [id])
    assert.equal(replacement.canvas(id).run?.appRestarts?.[0].state, 'consumed')
    assert.deepEqual(replacement.canvas(id).progress, [files, review])
  })
}

for (const reason of ['ordinary launch', 'wrong token', 'wrong executable', 'wrong build', 'cancelled relaunch', 'missing folder'] as const) {
  test(reason + ' cannot replay an authorization and keeps the checkpoint for manual Resume', t => {
    const { store, id, open, folder } = setup(t)
    const request = begin(store, id)
    finish(store, request)
    const token = prepare(store, request)
    if (reason === 'cancelled relaunch') store.cancelAppRestart()
    if (reason === 'missing folder') renameSync(folder, folder + '-moved')
    const supplied = reason === 'ordinary launch' ? undefined : reason === 'wrong token' ? 'unrelated' : token
    const build = reason === 'wrong executable' ? { ...desktop, path: 'old/Graphit.exe' }
      : reason === 'wrong build' ? { ...desktop, proof: 'stale' } : desktop
    const errors: string[] = []
    assert.deepEqual(open().takeAppRestart(supplied, build, message => errors.push(message)), [])
    assert.match(errors.join(' '), /could not confirm/)
    if (reason === 'missing folder') renameSync(folder + '-moved', folder)
    const recovered = open()
    assert.deepEqual(recovered.takeAppRestart(token, desktop), [])
    assert.equal(recovered.canvas(id).run?.appRestarts?.[0].state, 'failed')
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
    assert.deepEqual(restored.takeAppRestart(token, desktop).map(doc => doc.id), [other.id])
    assert.equal(restored.isActive(id, request.dispatchId), false)
    assert.deepEqual(open().takeAppRestart(token, desktop), [])
  })
}
