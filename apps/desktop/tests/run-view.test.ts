// node_modules/.bin/esbuild tests/run-view.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ExternalTargetError } from '../src/external-targets'
import { LibraryStore } from '../src/library'
import { beginRun } from '../src/run-state'
import { activityView, runView } from '../src/run-view'
import type { CanvasDoc, Graph, UsageAttempt } from '../src/shared'
import { example } from './example.mjs'

const idle = { stopping: false, prompts: [] }

function setup(t: TestContext, graph = example) {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-run-view-')))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const open = () => new LibraryStore(folder)
  const store = open()
  const { id } = store.newCanvas(store.openProject(folder).project.id)
  store.edit(id, graph)
  store.begin(id, 'run')
  const canvas = store.canvas(id)
  return { open, store, canvas, id, folder }
}

function usage(nodeId: string, attemptId: string, inputTokens: number): UsageAttempt {
  return { nodeId, attemptId, status: 'completed', provider: 'openai', model: 'gpt-5.3-codex',
    inputTokens, cachedInputTokens: 0, outputTokens: 0 }
}

test('follow a failed branch and its retry without attributing earlier edits to a later dispatch', t => {
  const { store, id, canvas, folder, open } = setup(t)
  const first = runView(canvas, idle)
  assert.deepEqual(first.blocked, [])
  const path = join(folder, 'guide.md')
  store.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Mapped' }, first.dispatchId,
    usage('files', 'map', 10))
  store.activity(id, { nodeId: 'files', kind: 'commentary', id: 'map:entry', text: 'Mapped' })
  store.activity(id, { nodeId: 'docs', kind: 'tool', status: 'completed', text: 'Edit guide', id: 'read:edit',
    editedPaths: [path, path, 'relative'], gitEvidence: [{ path, digest: 'private', oldStart: 0, newStart: 0 }] })
  store.checkpoint(id, { nodeId: 'docs', status: 'failed', output: 'Check failed' }, first.dispatchId,
    { ...usage('docs', 'read', 20), status: 'failed' })
  store.usage(id, { ...usage('structure', 'list', 1), status: 'running' })
  const live = runView(canvas, idle)
  assert.deepEqual(live.progress, { completed: 1, total: 4 })
  assert.deepEqual(live.failed, [{ nodeId: 'docs', output: 'Check failed' }])
  assert.deepEqual(live.blocked, [{ nodeId: 'overview', reason: 'dependency', blockedBy: ['docs'] }])
  assert.equal(live.terminal, false)
  assert.deepEqual(live.editedPaths, [path])
  assert.doesNotMatch(JSON.stringify(live), /gitEvidence|private|checkpointKey|referenceKey/)
  store.checkpoint(id, { nodeId: 'structure', status: 'completed', output: 'Listed' }, first.dispatchId,
    usage('structure', 'list', 30))
  store.interrupt(id)
  assert.equal(runView(canvas, idle).status, 'failed')

  store.begin(id, { retry: 'docs' })
  const retry = runView(canvas, idle)
  assert.equal(retry.runId, first.runId)
  assert.notEqual(retry.dispatchId, first.dispatchId)
  assert.deepEqual(retry.mode, { retry: 'docs' })
  assert.deepEqual(retry.failed, [])
  assert.deepEqual(retry.activity, [])
  assert.equal(retry.usage.totalTokens, 60)
  store.activity(id, { nodeId: 'docs', kind: 'tool', status: 'failed', text: 'No edit', id: 'retry:edit',
    editedPaths: [join(folder, 'other.md')] })
  store.checkpoint(id, { nodeId: 'docs', status: 'completed', output: 'Checked' }, retry.dispatchId,
    usage('docs', 'retry', 40))
  store.interrupt(id)
  const restored = open().canvas(id)
  const done = runView(restored, idle)
  assert.equal(done.dispatchId, retry.dispatchId)
  assert.equal(done.status, 'completed')
  assert.deepEqual(done.progress, { completed: 3, total: 4 })
  assert.deepEqual(done.activity.map(item => item.text), ['No edit'])
  assert.deepEqual(done.editedPaths, [])
  assert.equal(done.usage.totalTokens, 100)
  const docs = done.nodes.find(node => node.nodeId === 'docs')!
  assert.deepEqual(docs.attemptIds, ['read', 'retry'])
  assert.equal(docs.usage.totalTokens, 60)
  assert.equal(docs.attempts[1].estimatedUsd, 0.00007)

  const all = activityView(restored)
  assert.deepEqual(all.activity.map(item => item.text), ['Mapped', 'Edit guide', 'No edit'])
  assert.deepEqual(all.editedPaths, [path])
  assert.equal(all.usage.totalTokens, 100)
  const log = activityView(restored, 'docs')
  assert.deepEqual(log.activity.map(item => item.text), ['Edit guide', 'No edit'])
  assert.deepEqual(log.editedPaths, [path])
  assert.equal(log.usage.totalTokens, 60)
  assert.equal(log.upstream?.totalTokens, 70)
  assert.doesNotMatch(JSON.stringify(log), /gitEvidence|private/)
  assert.throws(() => activityView(restored, 'unknown'), ExternalTargetError)
  store.begin(id, 'run')
  const fresh = runView(canvas, idle)
  assert.notEqual(fresh.runId, done.runId)
  assert.deepEqual(fresh.attempts, [])
  assert.equal(activityView(canvas).usage.totalTokens, 100)
})

test('only live prompt identities accompany the active handoff step and disappear on interruption', t => {
  const graph = structuredClone(example)
  graph.nodes[0].instruction = 'List the files. Inspect the folders.'
  const { store, id, canvas, open } = setup(t, graph)
  const { dispatchId } = canvas.run!
  const nodeId = 'files'
  const attemptId = 'inspect'
  store.usage(id, { nodeId, attemptId, status: 'running', stepIndex: 1 })
  store.checkpoint(id, { nodeId, status: 'running', handoff: {
    summary: 'Inspect files', steps: [
      { focus: 'List the files.', status: 'completed', output: 'Listed' },
      { focus: 'Inspect the folders.', status: 'running', attemptId },
    ],
  } })
  store.pendingDecision(id, dispatchId, { id: 1, nodeId, attemptId, kind: 'approval' })
  const prompts = [
    { id: 8, nodeId, attemptId, kind: 'approval' as const },
    { id: 9, nodeId, attemptId, kind: 'input' as const },
  ]
  const active = runView(canvas, { stopping: false, prompts: [...prompts, { ...prompts[0], attemptId: 'old' }] })
  assert.deepEqual(active.requests, prompts)
  assert.deepEqual(active.activeSteps, [{ nodeId, attemptId, stepIndex: 1, focus: 'Inspect the folders.' }])
  assert.deepEqual(runView(canvas, idle).requests, [])
  const interrupted = runView(open().canvas(id), { stopping: true, prompts })
  assert.equal(interrupted.status, 'interrupted')
  assert.equal(interrupted.terminal, true)
  assert.equal(interrupted.stopping, false)
  assert.deepEqual(interrupted.activeSteps, [])
  assert.deepEqual(interrupted.requests, [])
  assert.equal(interrupted.nodes[0].handoff?.steps[1].status, 'stopped')
})

test('distinguish rejected paths, missing producers and failed builds from ordinary waits', () => {
  const graph: Graph = structuredClone(example)
  const [files, docs, structure] = graph.nodes
  docs.rejected = true
  graph.startId = files.id
  graph.nodes.push({ ...files, id: 'outside' }, { ...files, id: 'missing',
    needs: [{ kind: 'source', producerIds: ['outside'], reason: 'Use the source.' }] },
    { ...files, id: 'inspect' })
  graph.edges.push({ source: 'outside', target: 'missing' }, { source: 'files', target: 'missing' },
    { source: 'structure', target: 'inspect' })
  const need = { kind: 'artifact' as const, target: 'bundle', producerIds: ['files'], reason: 'Preview' }
  structure.needs = [need]
  const doc: CanvasDoc = { id: 'canvas', projectId: 'project', graph, progress: [], activity: [] }
  const { canvas } = beginRun(doc, 'run', process.cwd(), [doc])
  const waiting = runView(canvas, idle)
  assert.deepEqual(waiting.blocked, [
    { nodeId: 'docs', reason: 'rejected', blockedBy: [] },
    { nodeId: 'missing', reason: 'missing-producer', blockedBy: ['outside'] },
    { nodeId: 'overview', reason: 'dependency', blockedBy: ['docs'] },
  ])
  canvas.run.buildDecisions = [{ childId: 'structure', need, state: 'failed', reason: 'No build provider' }]
  const view = runView(canvas, idle)
  assert.equal(view.buildDecisions[0].reason, 'No build provider')
  assert.equal(view.blocked.find(item => item.nodeId === 'structure')?.reason, 'build')
  assert.deepEqual(view.blocked.find(item => item.nodeId === 'inspect')?.blockedBy, ['structure'])
})

test('unrecorded usage leaves totals unknown without losing measurements for other tasks', t => {
  const { store, id, canvas } = setup(t)
  store.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Legacy' })
  store.checkpoint(id, { nodeId: 'docs', status: 'completed', output: 'Checked' }, canvas.run!.dispatchId,
    usage('docs', 'read', 20))
  const view = runView(canvas, idle)
  assert.equal(view.usage.totalTokens, undefined)
  assert.equal(view.usage.estimatedUsd, undefined)
  assert.equal(activityView(canvas).usage.totalTokens, undefined)
  assert.equal(activityView(canvas, 'docs').usage.totalTokens, 20)
  assert.equal(activityView(canvas, 'docs').upstream?.totalTokens, undefined)
})
