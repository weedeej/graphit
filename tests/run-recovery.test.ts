// node_modules/.bin/esbuild tests/run-recovery.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { example, type CanvasDoc, type Progress } from '../src/shared'

function setup(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-recovery-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const open = () => new LibraryStore(profile, profile)
  const store = open()
  const id = store.data.activeId
  const save = (doc: CanvasDoc) => writeFileSync(join(profile, 'canvases', id, 'canvas.json'), JSON.stringify(doc))
  return { store, id, open, save }
}

function completed(nodeId: string): Progress {
  return { nodeId, status: 'completed', output: 'Saved ' + nodeId }
}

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
