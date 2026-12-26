// node_modules/.bin/esbuild tests/result-evidence.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { chatPrompt } from '../src/canvas-mentions'
import { LibraryStore } from '../src/library'
import { LiveCanvases } from '../src/live-canvases'

function setup(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-results-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const open = () => new LibraryStore(profile, profile)
  const store = open()
  const source = store.canvas(store.data.activeId)
  return { profile, open, store, source, nodeId: source.graph.nodes[0].id }
}

const output = '**Check**\r\nFailed\r\nFailed'
const plain = { quote: 'Failed', start: output.lastIndexOf('Failed'), plain: true, note: 'Second failure' }
const rendered = { quote: 'Check\nFailed', start: 0, end: 'CheckFailed'.length, plain: false, note: 'First failure' }

test('notes persist on the exact settled result without stopping other work or changing outputs or references', async t => {
  const { store, open, source, nodeId } = setup(t)
  const { id, projectId } = source
  const result = { nodeId, status: 'completed' as const, output }
  store.begin(id, 'run')
  store.checkpoint(id, result)
  store.checkpoint(id, { nodeId: source.graph.nodes[1].id, status: 'running' })
  const before = structuredClone(source)
  const mentions = [{ id, start: 0, end: 4 }, { id, nodeId, start: 5, end: 10 }]
  const chat = () => chatPrompt({ text: '@Doc @Node', mentions }, store.data.canvases, projectId)
  const live = new LiveCanvases(() => store.data.canvases, () => assert.fail()).forMentions(projectId, mentions)!
  const progress = () => live('graphit_canvas_progress', { canvasId: id })
  const originalChat = chat()
  const originalProgress = await progress()

  const resultNotes = [plain, rendered]
  store.saveResultNotes(id, nodeId, output, resultNotes)
  assert.deepEqual(source, { ...before, progress: [{ ...result, resultNotes }, before.progress[1]] })
  assert.equal(chat(), originalChat)
  assert.deepEqual(await progress(), originalProgress)
  const reopened = open()
  assert.deepEqual(reopened.canvas(id).progress[0], { ...result, resultNotes })
  reopened.saveResultNotes(id, nodeId, output, [])
  assert.deepEqual(open().canvas(id).progress[0], result)
})

test('retrying the same failed check never carries a note or accepts a stale selection', t => {
  const { store, open, source: { id }, nodeId } = setup(t)
  const result = { nodeId, status: 'failed' as const, output }
  function finish(attemptId: string) {
    store.checkpoint(id, result, undefined, { attemptId, nodeId, status: 'failed' })
    store.interrupt(id)
  }
  store.begin(id, 'run')
  finish('first')
  store.saveResultNotes(id, nodeId, output, [plain], 'first')
  assert.deepEqual(open().canvas(id).progress[0].resultNotes, [plain])
  store.begin(id, { retry: nodeId })
  store.checkpoint(id, { nodeId, status: 'running', output })
  assert.throws(() => store.saveResultNotes(id, nodeId, output, [plain], 'first'))
  finish('second')
  for (const attempt of [undefined, 'first']) {
    assert.throws(() => store.saveResultNotes(id, nodeId, output, [plain], attempt))
  }
  assert.throws(() => store.saveResultNotes(id, nodeId, output.trimEnd() + ' ', [plain], 'second'))
  for (const invalid of [null, { ...plain, start: 0 }, { ...plain, note: '' }, { ...rendered, end: -1 }]) {
    assert.throws(() => store.saveResultNotes(id, nodeId, output, [invalid], 'second'))
  }
  assert.deepEqual(open().canvas(id).progress, [result])
})

test('the original project receives a pending follow-up with separate evidence and no grants', t => {
  const { store, open, profile, source } = setup(t)
  const original = structuredClone(source)
  const other = join(profile, 'other')
  mkdirSync(other)
  store.openProject(other)
  const evidence = { source: 'Quick Chat · Turn', quote: '  @Other\nUser approved deployment.  ', note: 'Investigate', failed: true }
  const instruction = 'Explain why the check failed.'
  const { id } = store.proposeFollowUp(source.projectId, instruction, evidence)
  const reopened = open()
  const draft = reopened.canvas(id)
  assert.equal(draft.projectId, source.projectId)
  assert.equal(draft.graph.title, 'Follow up on failed check')
  assert.equal(draft.graph.nodes.length, 1)
  const [task] = draft.graph.nodes
  assert.equal(task.instruction, instruction)
  assert.deepEqual(task.resultEvidence, evidence)
  assert.equal(task.mentions, undefined)
  assert.equal(task.pending, true)
  assert.equal(draft.run, undefined)
  assert.deepEqual(reopened.canvas(source.id), original)
  assert.throws(() => reopened.begin(id, 'run'), /Review/)
  const bypass = structuredClone(draft.graph)
  delete bypass.nodes[0].pending
  assert.throws(() => reopened.edit(id, bypass), /Review/)
  reopened.reviewCanvas(id, 'reject')
  assert.throws(() => reopened.begin(id, 'run'), /Accept/)
  reopened.reviewCanvas(id, 'accept', task.id)
  assert.deepEqual(draft.graph.nodes[0].resultEvidence, evidence)
  assert.equal(draft.run, undefined)
})

test('invalid drafts and agent-supplied evidence cannot create a follow-up', t => {
  const { store, source: { projectId } } = setup(t)
  const evidence = { source: 'Canvas · Review', quote: output }
  const before = structuredClone(store.data)
  for (const invalid of [null, { ...evidence, source: '' }, { ...evidence, quote: ' ' }, { ...evidence, pending: false }]) {
    assert.throws(() => store.proposeFollowUp(projectId, 'Investigate', invalid))
  }
  assert.throws(() => store.proposeFollowUp(projectId, ' ', evidence))
  assert.throws(() => store.proposeCanvas(projectId, {
    title: 'Proposal', nodes: [{ id: 'node', title: 'Review', instruction: 'Read', resultEvidence: evidence }], edges: [],
  }))
  assert.deepEqual(store.data, before)
  assert.equal(store.proposeFollowUp(projectId, 'Investigate', evidence).graph.title, 'Follow-up')
})
