// node_modules/.bin/esbuild tests/run-recovery.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { chooseCanvasModel, resolveModelSettings } from '../src/model-preferences'
import { prepareRun } from '../src/plan'
import type { CanvasDoc, ModelSettings, Progress } from '../src/shared'
import { example, seedExample } from './example.mjs'
import { assertUnavailableCanvas, damageCanvas } from './unavailable-canvas'

function setup(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-recovery-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  seedExample(profile, profile)
  const open = () => new LibraryStore(profile)
  const store = open()
  const id = store.data.activeId
  const save = (doc: CanvasDoc) => writeFileSync(join(profile, 'canvases', id, 'canvas.json'), JSON.stringify(doc))
  return { store, id, open, save, profile }
}

function completed(nodeId: string): Progress {
  return { nodeId, status: 'completed', output: 'Saved ' + nodeId }
}

function stoppedModelRun(t: TestContext, agentNode?: ModelSettings) {
  const fixture = setup(t)
  const { store, id } = fixture
  const { projectId } = store.canvas(id)
  const graph = structuredClone(example)
  graph.modelSettings = { model: 'canvas', effort: 'low' }
  const [files, docs, structure, overview] = graph.nodes
  files.modelSettings = {}
  structure.modelSettings = { model: 'independent' }
  overview.modelSettings = { model: 'review' }
  if (agentNode) {
    docs.agentCreated = true
    store.setModelPreference(projectId, 'agentNode', agentNode)
  }
  store.edit(id, graph)
  store.begin(id, 'run')
  for (const { id: nodeId } of graph.nodes) {
    store.activity(id, { nodeId, id: 'log', kind: 'commentary', text: 'Working on ' + nodeId })
    store.checkpoint(id, nodeId === overview.id ? { nodeId, status: 'running' } : completed(nodeId))
  }
  store.stop(id)
  const stopped = structuredClone(store.canvas(id))
  assert.equal(stopped.run?.status, 'stopped')
  assert.deepEqual(stopped.progress, [
    completed('files'), completed('docs'), completed('structure'), { nodeId: 'overview', status: 'stopped' },
  ])
  assert.deepEqual(stopped.activity.map(event => event.nodeId), graph.nodes.map(node => node.id))
  return { ...fixture, stopped, projectId }
}

test('a stopped run survives tab changes and resumes and retries only with the updated inherited inputs', t => {
  const { store, id, open, stopped, projectId } = stoppedModelRun(t)
  const other = store.newCanvas(projectId, { model: 'other' })
  assert.equal(store.data.activeId, other.id)
  const restored = open()
  restored.setTabs(restored.data.tabs, id)
  assert.deepEqual(restored.canvas(id), stopped)

  const choice = { model: 'canvas', effort: 'high' }
  const changed = chooseCanvasModel(stopped.graph, choice)
  restored.edit(id, changed)
  const retained = [completed('files'), completed('structure')]
  assert.deepEqual(restored.canvas(id).progress, retained)
  const reopened = open()
  const saved = reopened.canvas(id)
  assert.deepEqual(saved.progress, retained)
  assert.deepEqual(saved.activity, stopped.activity)
  assert.deepEqual(saved.run?.graph, stopped.graph)
  assert.deepEqual(saved.run?.nodes.map(n => n.status), ['completed', 'stale', 'completed', 'stale'])
  const prior = reopened.begin(id, 'resume')
  const { graph } = reopened.canvas(id).run!
  const plan = prepareRun(graph, prior, 'resume')
  assert.deepEqual(plan.retained, retained)
  assert.deepEqual(plan.pending.map(node => node.id), ['docs', 'overview'])
  assert.deepEqual(plan.pending.map(node => resolveModelSettings({ kind: 'node', graph, node })),
    [choice, { model: 'review' }])
  const revised = { ...completed('docs'), output: 'Revised docs' }
  reopened.checkpoint(id, revised)
  reopened.checkpoint(id, completed('overview'))
  reopened.interrupt(id)

  const finished = open()
  assert.deepEqual(finished.canvas(id).progress, [...retained, revised, completed('overview')])
  const retry = { retry: 'docs' }
  const results = finished.begin(id, retry)
  const run = finished.canvas(id).run!
  const retried = prepareRun(run.graph, results, retry)
  assert.deepEqual(retried.retained, retained)
  assert.deepEqual(retried.pending.map(node => node.id), ['docs'])
  assert.deepEqual(resolveModelSettings({ kind: 'node', graph: run.graph, node: retried.pending[0] }), choice)
  assert.deepEqual(finished.canvas(id).activity, stopped.activity)
})

test('retrying one inherited branch preserves Retry for its sibling across reopen', t => {
  const { store, id, open } = setup(t)
  const graph = structuredClone(example)
  graph.modelSettings = { model: 'original' }
  graph.nodes[0].modelSettings = { model: 'pinned' }
  store.edit(id, graph)
  store.begin(id, 'run')
  for (const { id: nodeId, modelSettings } of graph.nodes) {
    store.checkpoint(id, completed(nodeId), store.canvas(id).run!.dispatchId, {
      nodeId, attemptId: 'first-' + nodeId, status: 'completed', model: (modelSettings ?? graph.modelSettings).model,
    })
  }
  store.interrupt(id)
  store.edit(id, chooseCanvasModel(graph, { model: 'updated' }))

  const valid = [completed('files')]
  for (const retry of ['docs', 'structure']) {
    const reopened = open()
    assert.deepEqual(reopened.canvas(id).progress, valid)
    assert.throws(() => reopened.dispatch(id, { retry: 'overview' }), /completed upstream tasks/)
    const { plan } = reopened.dispatch(id, { retry })
    assert.deepEqual(plan.pending.map(node => node.id), [retry])
    assert.deepEqual(plan.retained, valid)
    assert.deepEqual(plan.outputs, new Map(valid.map(event => [event.nodeId, event.output])))
    const revised = { ...completed(retry), output: 'Updated ' + retry }
    reopened.checkpoint(id, revised, reopened.canvas(id).run!.dispatchId, {
      nodeId: retry, attemptId: 'retry-' + retry, status: 'completed', model: 'updated',
    })
    reopened.interrupt(id)
    valid.push(revised)
  }
  const { plan } = open().dispatch(id, 'resume')
  assert.deepEqual(plan.retained, valid)
  assert.deepEqual(plan.pending.map(node => node.id), ['overview'])
})

test('recovery compares the saved canvas selection to the one that produced its checkpoints', t => {
  const { id, open, save, stopped } = stoppedModelRun(t)
  save({ ...stopped, graph: chooseCanvasModel(stopped.graph, { model: 'changed' }) })
  const recovered = open().canvas(id)
  assert.deepEqual(recovered.progress, [completed('files'), completed('structure')])
  assert.deepEqual(recovered.activity, stopped.activity)
  assert.deepEqual(open().canvas(id), recovered)
})

test('an agent default masks a canvas change until the effective agent setting changes', t => {
  const agent = { provider: 'local', model: 'agent', effort: 'high' }
  const { store, id, open, save, projectId, stopped } = stoppedModelRun(t, agent)
  store.edit(id, chooseCanvasModel(stopped.graph, { model: 'other' }))
  const reopened = open()
  const masked = structuredClone(reopened.canvas(id))
  assert.deepEqual(masked.progress, stopped.progress)
  assert.deepEqual(masked.run, stopped.run)
  assert.deepEqual(masked.activity, stopped.activity)

  reopened.setModelPreference(projectId, 'agentNode', { ...agent, effort: 'low' })
  const retained = [completed('files'), completed('structure')]
  assert.deepEqual(reopened.canvas(id).progress, retained)
  // A newer project preference can be on disk alongside the older canvas file.
  save(masked)
  const recovered = open()
  assert.deepEqual(recovered.canvas(id).progress, retained)
  assert.deepEqual(recovered.canvas(id).activity, stopped.activity)
  assert.deepEqual(recovered.begin(id, 'resume'), retained)
})

test('Stop freezes live clocks and a retry keeps the prior workers and their original durations', t => {
  const { store, id, open } = setup(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const nodeId = 'files'
  store.begin(id, 'run')
  const { dispatchId, startedAt } = store.canvas(id).run!
  assert.equal(startedAt, now)
  const first = { nodeId, attemptId: 'first', status: 'running' as const, startedAt: ++now }
  store.checkpoint(id, { nodeId, status: 'running', startedAt: now }, dispatchId, first)
  const worker = { ...first, id: 'one', kind: 'tool' as const, text: 'Subagent Helper · Started', startedAt: ++now,
    subagent: { id: 'one', name: 'Helper', state: 'running' as const, lifecycle: true as const, streaming: true } }
  store.activity(id, worker, dispatchId)
  const other = { ...worker, id: 'two', startedAt: ++now, subagent: { ...worker.subagent, id: 'two' } }
  store.activity(id, other, dispatchId)
  const tool = { ...first, id: 'read', kind: 'tool' as const, text: 'Read file', startedAt: ++now }
  store.activity(id, tool, dispatchId)
  const finished = store.activity(id, {
    ...other, status: 'completed', text: 'Subagent Helper · Completed', endedAt: ++now,
    subagent: { id: 'two', name: 'Helper', state: 'completed', lifecycle: true },
  }, dispatchId)
  const stoppedAt = ++now
  store.stop(id, dispatchId)
  now++
  const reopened = open()
  const stopped = structuredClone(reopened.canvas(id))
  assert.equal(stopped.run?.startedAt, startedAt)
  assert.equal(stopped.run?.endedAt, stoppedAt)
  assert.equal(stopped.progress[0].endedAt, stoppedAt)
  assert.equal(stopped.usageAttempts?.[0].endedAt, stoppedAt)
  assert.deepEqual(stopped.activity.map(row => row.endedAt), [stoppedAt, finished!.endedAt, stoppedAt])
  assert.deepEqual(stopped.activity[1], finished)
  assert.deepEqual(stopped.activity[0].subagent, { id: 'one', name: 'Helper', state: 'stopped', lifecycle: true })
  assert.equal(stopped.activity[2].status, undefined)

  reopened.begin(id, { retry: nodeId })
  const retry = reopened.canvas(id).run!
  assert.equal(retry.startedAt, now)
  assert.equal(retry.endedAt, undefined)
  const attempt = { ...first, attemptId: 'retry', startedAt: ++now }
  reopened.checkpoint(id, { nodeId, status: 'running', startedAt: now }, retry.dispatchId, attempt)
  reopened.activity(id, { ...worker, attemptId: attempt.attemptId, startedAt: ++now }, retry.dispatchId)
  const endedAt = ++now
  reopened.checkpoint(id, { ...completed(nodeId), startedAt: attempt.startedAt, endedAt }, retry.dispatchId,
    { ...attempt, status: 'completed', endedAt })
  assert.equal(reopened.canvas(id).activity.at(-1)?.endedAt, endedAt)
  now++
  reopened.interrupt(id, retry.dispatchId)
  const saved = open().canvas(id)
  assert.deepEqual(saved.activity.slice(0, -1), stopped.activity)
  assert.notEqual(saved.activity.at(-1)?.id, stopped.activity[0].id)
  assert.equal(saved.activity.at(-1)?.attemptId, attempt.attemptId)
  assert.equal(saved.activity.at(-1)?.endedAt, endedAt)
  assert.equal(saved.progress[0].endedAt, endedAt)
  assert.equal(saved.run?.endedAt, now)
})

test('an unexpected exit restores worker state changes and public activity without counting time offline', t => {
  const { store, id, open } = setup(t)
  store.begin(id, 'run')
  const nodeId = 'files'
  const startedAt = Date.now()
  const attempt = { nodeId, startedAt, status: 'running' as const, attemptId: 'first' }
  store.checkpoint(id, { nodeId, status: 'running', startedAt }, undefined, attempt)
  const subagent = { id: 'agent', name: 'Helper', state: 'running' as const }
  const worker = { ...attempt, kind: 'tool' as const, id: subagent.id, text: 'Subagent Helper · Started' }
  store.activity(id, { ...worker, subagent: { ...subagent, lifecycle: true, streaming: true } })
  const message = store.activity(id, { nodeId, id: 'first:msg', attemptId: attempt.attemptId, kind: 'commentary',
    subagent, text: 'Reviewing the guide.' })
  const waiting = { ...subagent, lifecycle: true as const, state: 'waiting' as const }
  store.activity(id, { ...worker, subagent: waiting })
  store.activity(id, { ...worker, subagent: { ...waiting, name: 'Reviewer' } })

  const saved = open().canvas(id)
  assert.equal(saved.run?.status, 'interrupted')
  assert.equal(saved.run?.endedAt, undefined)
  assert.equal(saved.progress[0].endedAt, undefined)
  assert.equal(saved.usageAttempts?.[0].endedAt, undefined)
  const [child, note] = saved.activity
  assert.equal(child.startedAt, startedAt)
  assert.equal(child.endedAt, undefined)
  assert.equal(child.subagent?.state, 'stopped')
  assert.equal(child.subagent?.name, 'Reviewer')
  assert.equal(child.subagent?.streaming, undefined)
  assert.deepEqual(note, message)
  assert.deepEqual(open().canvas(id), saved)
})

test('a corrected worker completion time survives exit before the parent finishes', t => {
  const { store, id, open } = setup(t)
  store.begin(id, 'run')
  const nodeId = 'files'
  const startedAt = Date.now()
  const attemptId = 'first'
  store.usage(id, { nodeId, attemptId, startedAt, status: 'running' })
  const worker = { nodeId, attemptId, id: 'agent', kind: 'tool' as const, status: 'completed' as const,
    subagent: { id: 'agent', name: 'Helper', state: 'completed' as const, lifecycle: true as const },
    text: 'Subagent Helper · Completed' }
  store.activity(id, worker)
  const corrected = store.activity(id, { ...worker, startedAt, endedAt: Date.now() })
  assert.deepEqual(open().canvas(id).activity, [corrected])
})

test('withdrawn worker commentary stays removed after an unexpected exit', t => {
  const { store, id, open } = setup(t)
  store.begin(id, 'run')
  const attempt = { nodeId: 'files', attemptId: 'first' }
  store.usage(id, { ...attempt, status: 'running' })
  const note = { ...attempt, id: 'message', kind: 'commentary' as const,
    subagent: { id: 'agent', name: 'Helper', state: 'running' as const } }
  store.activity(id, { ...note, text: 'Provisional message.' })
  store.usage(id, { ...attempt, status: 'running', inputTokens: 1 })
  store.activity(id, { ...note, text: '' })
  assert.deepEqual(store.canvas(id).activity, [])
  assert.deepEqual(open().canvas(id).activity, [])
})

test('Stop keeps a reported tool start without recording a negative duration under clock skew', t => {
  const { store, id, open } = setup(t)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  store.begin(id, 'run')
  store.activity(id, { nodeId: 'files', kind: 'tool', id: 'read', text: 'Read guide', status: 'running', startedAt: now + 1 })
  store.stop(id)
  const [tool] = store.canvas(id).activity
  assert.equal(tool.startedAt, now + 1)
  assert.equal(tool.endedAt, undefined)
  assert.deepEqual(open().canvas(id).activity, [tool])
})

test('a handoff ends outstanding tools and ignores late updates from the previous attempt', t => {
  const { store, id, open } = setup(t)
  store.begin(id, 'run')
  const nodeId = 'files'
  const startedAt = Date.now()
  const progress = { nodeId, startedAt, status: 'running' as const }
  const source = { ...progress, attemptId: 'source' }
  store.checkpoint(id, progress, undefined, source)
  const tool = { ...source, id: 'read', kind: 'tool' as const, text: 'Read guide' }
  store.activity(id, tool)
  const endedAt = Date.now()
  store.checkpoint(id, progress, undefined, { ...source, status: 'completed', endedAt })
  const step = { ...progress, attemptId: 'step', stepIndex: 0 }
  store.usage(id, step)
  store.activity(id, { ...tool, attemptId: step.attemptId })
  store.activity(id, { ...tool, text: 'Late update' })
  const [previous, current] = store.canvas(id).activity
  assert.equal(previous.text, tool.text)
  assert.equal(previous.endedAt, endedAt)
  assert.equal(previous.status, undefined)
  assert.equal(current.status, 'running')
  assert.equal(current.endedAt, undefined)
  store.stop(id)
  const saved = open().canvas(id)
  assert.deepEqual(saved.activity.map(row => row.attemptId), [source.attemptId, step.attemptId])
  assert.deepEqual(saved.activity.map(row => row.endedAt), [endedAt, saved.run?.endedAt])
})

test('unusable optional timing and worker metadata leave the saved activity and result available', t => {
  const { store, id, open, save } = setup(t)
  const entry = { nodeId: 'files', kind: 'tool' as const, id: 'tool', text: 'Read guide' }
  const start = Date.now()
  const result = completed(entry.nodeId)
  save({
    ...store.canvas(id), progress: [{ ...result, startedAt: start, endedAt: start - 1 }],
    activity: [{ ...entry, startedAt: -1, subagent: { id: '', name: 'Helper', state: 'completed' } }],
  })
  const saved = open().canvas(id)
  assert.deepEqual(saved.progress, [result])
  assert.deepEqual(saved.activity, [entry])
  assert.deepEqual(open().canvas(id), saved)
})

test('an older canvas without a run record resumes from completed results and keeps past usage', t => {
  const { store, id, open, save } = setup(t)
  const { projectId } = store.canvas(id)
  const files = { nodeId: 'files', attemptId: 'legacy', status: 'completed' as const, inputTokens: 17 }
  save({
    id, projectId, graph: example, activity: [], usageAttempts: [files],
    progress: [completed('files'), { nodeId: 'docs', status: 'running' }],
  })
  const restored = open()
  assert.deepEqual(restored.canvas(id).progress, [completed('files'), { nodeId: 'docs', status: 'stopped' }])
  restored.begin(id, 'resume')
  const resumed = open().canvas(id)
  assert.deepEqual(resumed.progress, [completed('files')])
  assert.deepEqual(resumed.usageAttempts, [files])
  assert.equal(resumed.run?.projectId, projectId)
  assert.equal(resumed.run?.nodes.find(n => n.nodeId === 'files')?.status, 'completed')
})

test('reopening an older canvas counts cumulative snapshots once and ignores late updates', t => {
  const { store, id, open, save } = setup(t)
  const prior = { nodeId: 'files', attemptId: 'first', status: 'failed' as const, inputTokens: 4 }
  const retry = { nodeId: 'files', attemptId: 'retry' }
  save({
    ...store.canvas(id), progress: [completed('files')],
    usageAttempts: [
      prior,
      { ...retry, status: 'running', model: 'chosen', inputTokens: 6 },
      { ...retry, status: 'running', inputTokens: 12, cachedInputTokens: 3 },
      { ...retry, status: 'completed', outputTokens: 8 },
      { ...retry, status: 'running', inputTokens: 6 },
    ],
  })
  const recovered = open().canvas(id)
  assert.deepEqual(recovered.usageAttempts, [
    prior,
    { ...retry, status: 'completed', model: 'chosen', inputTokens: 12, cachedInputTokens: 3, outputTokens: 8 },
  ])
  assert.deepEqual(open().canvas(id), recovered)
})

test('a replaced handoff step result cannot be resumed after an interruption', t => {
  const { store, id, open, save } = setup(t)
  const graph = structuredClone(example)
  const task = graph.nodes.find(n => n.id === 'docs')!
  task.instruction = 'Read the guide. Read the release notes.'
  store.edit(id, graph)
  store.begin(id, 'run')
  store.checkpoint(id, completed('files'))
  const attempt = { nodeId: task.id, stepIndex: 0, attemptId: 'guide', status: 'completed' as const }
  store.checkpoint(id, { nodeId: task.id, status: 'running', handoff: {
    summary: 'Review the documentation.',
    steps: [
      { focus: 'Read the guide.', status: 'completed', attemptId: attempt.attemptId, output: 'Guide reviewed.' },
      { focus: 'Read the release notes.', status: 'pending' },
    ],
  } }, store.canvas(id).run!.dispatchId, attempt)
  const saved = open().canvas(id)
  const step = saved.progress.find(p => p.nodeId === task.id)!.handoff!.steps[0]
  assert.equal(step.output, 'Guide reviewed.')
  step.output = 'Unrelated replacement'
  save(saved)
  const restored = open()
  assert.deepEqual(restored.begin(id, 'resume'), [completed('files')])
  assert.deepEqual(restored.canvas(id).usageAttempts, [attempt])
})

for (const end of ['stop', 'interrupt', 'reopen'] as const) {
  test(end + ' preserves only finished handoff work and only Stop publishes generated cards', t => {
    const { store, id, open } = setup(t)
    const graph = structuredClone(example)
    const [task] = graph.nodes
    task.instruction = 'Read the guide. Read the release notes.'
    store.edit(id, graph)
    store.begin(id, 'run')
    const source = { title: 'Overview', description: 'Source result' }
    const guide = { title: 'Guide', description: 'Step result' }
    store.checkpoint(id, { nodeId: task.id, status: 'running', handoff: {
      summary: 'Check the documentation.', output: 'Found docs.', additions: [source],
      steps: [
        { focus: 'Read the guide.', status: 'completed', output: 'Guide reviewed.', additions: [source, guide] },
        { focus: 'Read the release notes.', status: 'running', output: 'Unfinished',
          additions: [{ title: 'Notes', description: 'In progress' }] },
      ],
    } })
    if (end !== 'reopen') store[end](id)
    const saved = (end === 'reopen' ? open() : store).canvas(id)
    const [result] = saved.progress
    assert.equal(result.status, 'stopped')
    assert.equal(result.output, 'Found docs.\n\nGuide reviewed.')
    assert.deepEqual(result.handoff?.steps.map(step => step.status), ['completed', 'stopped'])
    assert.deepEqual(saved.graph.nodes.filter(n => n.additionOf === task.id).map(n => n.title),
      end === 'stop' ? ['Overview', 'Guide'] : [])
    assert.deepEqual(open().canvas(id), saved)
  })
}

test('undoing a move keeps model choices and results across reopen and retry', t => {
  const { store, id, open } = setup(t)
  const graph = structuredClone(example)
  const docs = graph.nodes.find(n => n.id === 'docs')!
  docs.modelSettings = docs.inheritedModelSettings = { model: 'chosen', effort: 'high' }
  const moved = structuredClone(graph)
  moved.nodes.find(n => n.id === 'docs')!.x += 100
  store.edit(id, moved)
  store.begin(id, 'run')
  const results = moved.nodes.map(n => completed(n.id))
  for (const event of results) store.checkpoint(id, event)
  store.edit(id, graph)

  const restored = open()
  const canvas = restored.canvas(id)
  assert.deepEqual(canvas.graph, graph)
  assert.deepEqual(canvas.run?.graph, moved)
  assert.deepEqual(canvas.progress, results)
  restored.begin(id, { retry: 'docs' })
  assert.deepEqual(restored.canvas(id).progress, [completed('files'), completed('structure')])
})

test('old rule matches revert to their original settings on reopen, resume and retry', t => {
  const { store, id, open, save } = setup(t)
  const graph = structuredClone(example)
  const [files, docs, , overview] = graph.nodes
  files.modelSettings = { model: 'manual', effort: 'high' }
  docs.modelSettings = docs.inheritedModelSettings = { provider: 'private', model: 'original' }
  overview.modelSettings = {}
  store.edit(id, graph)
  store.begin(id, 'run')
  const results = [completed(files.id), completed(docs.id)]
  for (const result of results) store.checkpoint(id, result)
  store.interrupt(id)

  const legacy = structuredClone(store.canvas(id))
  const rule = { text: 'docs', settings: { model: 'routed', provider: 'private' } }
  Object.assign(legacy.run!, { preferences: [rule] })
  // The approved snapshot and editable canvas can contain different matches.
  for (const saved of [legacy.graph, legacy.run!.graph]) {
    saved.nodes[1].modelSettings = rule.settings
    saved.nodes[2].inheritedModelSettings = null
    saved.nodes[2].modelSettings = { model: saved === legacy.graph ? 'previous' : 'routed' }
  }
  save(legacy)
  const restored = open()
  const canvas = restored.canvas(id)
  assert.deepEqual(canvas.graph, graph)
  assert.deepEqual(canvas.run?.graph, graph)
  assert.equal('preferences' in canvas.run!, false)
  assert.deepEqual(restored.begin(id, 'resume'), results)
  assert.deepEqual(restored.canvas(id).run?.graph, graph)
  const reopened = open()
  reopened.begin(id, { retry: docs.id })
  assert.deepEqual(reopened.canvas(id).run?.graph, graph)
  assert.deepEqual(reopened.canvas(id).progress, [completed(files.id)])
})

const docs = { id: 1, nodeId: 'docs', attemptId: 'review', kind: 'approval' as const }
const structure = { id: 2, nodeId: 'structure', attemptId: 'inspect', kind: 'input' as const }

function awaitingDecision(t: TestContext) {
  const fixture = setup(t)
  const { store, id } = fixture
  store.begin(id, 'run')
  const { dispatchId } = store.canvas(id).run!
  store.checkpoint(id, completed('files'), dispatchId)
  for (const decision of [docs, structure]) {
    const { nodeId, attemptId } = decision
    store.checkpoint(id, { nodeId, status: 'running' }, dispatchId)
    store.usage(id, { nodeId, attemptId, status: 'running', inputTokens: 11 }, dispatchId)
    store.pendingDecision(id, dispatchId, decision)
  }
  assert.deepEqual(new Set(store.canvas(id).run!.pendingDecisions), new Set([docs, structure]))
  store.resolveDecision(id, dispatchId, docs.id)
  const usage = { nodeId: docs.nodeId, attemptId: docs.attemptId, status: 'completed' as const, outputTokens: 7 }
  store.checkpoint(id, completed('docs'), dispatchId, usage)
  return { ...fixture, dispatchId }
}

test('a closed canvas recovers its approved graph, join, attempts and only the unresolved decision', t => {
  const { store, id, open, dispatchId } = awaitingDecision(t)
  const { projectId, run } = store.canvas(id)
  store.setTabs([], '')
  const restored = open()
  const canvas = restored.canvas(id)
  const saved = canvas.run!
  assert.equal(restored.data.tabs.length, 0)
  assert.equal(saved.id, run!.id)
  assert.equal(saved.projectId, projectId)
  assert.equal(saved.folder, store.workspace(id))
  assert.equal(saved.mode, 'run')
  assert.equal('preferences' in saved, false)
  assert.deepEqual(saved.graph, example)
  assert.equal(saved.status, 'interrupted')
  assert.equal(restored.isActive(id, dispatchId), false)
  const join = saved.nodes.find(n => n.nodeId === 'overview')!
  assert.deepEqual(new Set(join.parents), new Set(['docs', 'structure']))
  assert.equal(join.status, 'waiting')
  assert.deepEqual(saved.pendingDecisions, [structure])
  assert.deepEqual(saved.nodes.find(n => n.nodeId === 'docs')?.attemptIds, [docs.attemptId])
  assert.deepEqual(canvas.usageAttempts, [
    { nodeId: 'docs', attemptId: docs.attemptId, status: 'completed', inputTokens: 11, outputTokens: 7 },
    { nodeId: 'structure', attemptId: structure.attemptId, status: 'stopped', inputTokens: 11 },
  ])
  assert.deepEqual(open().canvas(id), canvas)
  restored.begin(id, 'resume')
  const resumed = restored.canvas(id)
  assert.deepEqual(resumed.progress, [completed('files'), completed('docs')])
  assert.equal(resumed.run?.id, saved.id)
  assert.deepEqual(resumed.run?.pendingDecisions, [])
  assert.equal(resumed.run?.nodes.find(n => n.nodeId === 'structure')?.status, 'ready')
})

test('a different project cannot inherit approval, pending decisions or results from the original folder', t => {
  const { store, id, open, save } = awaitingDecision(t)
  const { project } = store.openProject(mkdtempSync(join(store.workspace(id), 'other-project-')))
  save({ ...store.canvas(id), projectId: project.id })
  const restored = open()
  assert.deepEqual(restored.canvas(id).progress, [])
  assert.equal(restored.canvas(id).run, undefined)
  restored.begin(id, 'run')
  assert.equal(restored.canvas(id).run?.folder, project.folder)
})

test('Stop survives reopening and old callbacks cannot complete work or answer a new prompt', t => {
  const { store, id, open, dispatchId } = awaitingDecision(t)
  store.stop(id, dispatchId)
  store.interrupt(id, dispatchId)
  store.checkpoint(id, completed('structure'), dispatchId)
  const restored = open()
  const stopped = restored.canvas(id)
  assert.equal(stopped.run?.status, 'stopped')
  assert.deepEqual(stopped.run?.pendingDecisions, [])
  assert.deepEqual(new Set(stopped.progress), new Set([
    completed('files'), completed('docs'), { nodeId: 'structure', status: 'stopped' },
  ]))
  assert.equal(stopped.usageAttempts?.find(a => a.attemptId === structure.attemptId)?.status, 'stopped')

  restored.begin(id, 'resume')
  const next = restored.canvas(id).run!.dispatchId
  assert.notEqual(next, dispatchId)
  const decision = { ...structure, attemptId: 'inspect-again' }
  const { nodeId, attemptId } = decision
  restored.checkpoint(id, { nodeId, status: 'running' }, next)
  restored.usage(id, { nodeId, attemptId, status: 'running' }, next)
  restored.pendingDecision(id, next, decision)
  const current = structuredClone(restored.canvas(id))
  restored.resolveDecision(id, dispatchId, decision.id)
  restored.pendingDecision(id, dispatchId, docs)
  restored.checkpoint(id, completed(nodeId), dispatchId)
  restored.usage(id, { nodeId, attemptId: structure.attemptId, status: 'completed' }, dispatchId)
  restored.activity(id, { nodeId, id: 'late', kind: 'commentary', text: 'Late' }, dispatchId)
  restored.stop(id, dispatchId)
  restored.interrupt(id, dispatchId)
  assert.equal(restored.isActive(id, next), true)
  assert.deepEqual(restored.canvas(id), current)
  assert.deepEqual(open().canvas(id).run?.pendingDecisions, [decision])
})

test('retry saves its scope without reusing the old join or counting the same attempt twice', t => {
  const { store, id, open } = setup(t)
  store.begin(id, 'run')
  const run = store.canvas(id).run!
  const usage = { nodeId: 'docs', attemptId: 'first', status: 'completed' as const, inputTokens: 22 }
  for (const node of example.nodes) {
    store.checkpoint(id, completed(node.id), run.dispatchId, node.id === 'docs' ? usage : undefined)
  }
  const retry = { retry: 'docs' }
  store.begin(id, retry)
  const { dispatchId } = store.canvas(id).run!
  assert.notEqual(dispatchId, run.dispatchId)
  const attempt = { nodeId: 'docs', attemptId: 'retry', status: 'running' as const }
  store.checkpoint(id, { nodeId: 'docs', status: 'running' }, dispatchId)
  store.usage(id, { ...attempt, inputTokens: 3 }, dispatchId)
  store.usage(id, { ...attempt, inputTokens: 15 }, dispatchId)
  const result = { ...completed('docs'), output: 'Updated' }
  const finished = { ...attempt, status: 'completed' as const, outputTokens: 5 }
  store.checkpoint(id, result, dispatchId, finished)
  store.checkpoint(id, result, dispatchId, finished)
  const restored = open().canvas(id)
  assert.equal(restored.run?.id, run.id)
  assert.deepEqual(restored.run?.mode, retry)
  assert.deepEqual(restored.run?.nodes.find(n => n.nodeId === 'docs')?.attemptIds, ['first', 'retry'])
  assert.deepEqual(restored.progress, [completed('files'), completed('structure'), result])
  assert.deepEqual(restored.usageAttempts, [usage, { ...finished, inputTokens: 15 }])
  assert.deepEqual(open().canvas(id), restored)
})

test('recovery drops a changed or missing input and its join while retaining the unaffected sibling', t => {
  const { store, id, open, save } = setup(t)
  store.begin(id, 'run')
  for (const node of example.nodes) store.checkpoint(id, completed(node.id))
  const original = store.canvas(id)
  const changed = structuredClone(original)
  changed.graph.nodes.find(n => n.id === 'docs')!.instruction = 'Read only the changelog.'
  const replaced = structuredClone(original)
  replaced.progress.find(p => p.nodeId === 'docs')!.output = 'Different output'
  const missing = { ...original, progress: original.progress.filter(p => p.nodeId !== 'docs') }
  for (const stale of [changed, replaced, missing]) {
    save(stale)
    const restored = open()
    const recovered = restored.canvas(id)
    assert.deepEqual(recovered.progress, [completed('files'), completed('structure')])
    assert.equal(recovered.run?.nodes.find(n => n.nodeId === 'overview')?.status, 'stale')
    restored.begin(id, 'resume')
    assert.deepEqual(restored.canvas(id).progress, [completed('files'), completed('structure')])
    assert.equal(restored.canvas(id).run?.nodes.find(n => n.nodeId === 'overview')?.status, 'waiting')
  }
})

test('a linked canvas keeps independent results across edits and resume while its source is unavailable and after repair', t => {
  const { store, id, open, profile } = setup(t)
  const source = store.newCanvas(store.canvas(id).projectId)
  store.edit(source.id, { ...structuredClone(example), title: 'Source' })
  store.begin(source.id, 'run')
  store.checkpoint(source.id, { ...completed('files'), output: 'Source inventory' })
  store.interrupt(source.id)

  const graph = structuredClone(example)
  graph.nodes[1].context = { references: [{ id: source.id, nodeId: 'files' }] }
  store.edit(id, graph)
  store.begin(id, 'run')
  const results = graph.nodes.map(node => completed(node.id))
  for (const result of results) store.checkpoint(id, result)
  store.interrupt(id)
  assert.deepEqual(open().canvas(id).progress, results)

  const damage = damageCanvas(profile, source.id)
  const restored = assertUnavailableCanvas(profile, source.id)
  const retained = [completed('files'), completed('structure')]
  assert.deepEqual(restored.canvas(id).progress, retained)
  const edited = { ...graph, title: 'Edited while source unavailable' }
  restored.edit(id, edited)

  function checkResume(reopened: LibraryStore) {
    assert.deepEqual(reopened.canvas(id).graph, edited)
    assert.deepEqual(reopened.canvas(id).progress, retained)
    const { plan } = reopened.dispatch(id, 'resume')
    assert.deepEqual(plan.retained, retained)
    assert.deepEqual(plan.outputs, new Map(retained.map(event => [event.nodeId, event.output])))
    assert.deepEqual(plan.pending.map(node => node.id), ['docs', 'overview'])
  }
  checkResume(assertUnavailableCanvas(profile, source.id))
  damage.assertPreserved()
  damage.restore()
  const repaired = open()
  assert.deepEqual(repaired.canvas(source.id), source)
  checkResume(repaired)
})
