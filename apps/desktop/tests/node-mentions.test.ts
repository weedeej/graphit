// node_modules/.bin/esbuild tests/node-mentions.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import test from 'node:test'
import { chatPrompt, editDraft, insertMention } from '../src/canvas-mentions'
import { loadGraph, saveGraph } from '../src/graph-store'
import { progressAfterEdit } from '../src/plan'
import type { CanvasDoc, Progress } from '../src/shared'
import { example } from './example.mjs'

test('edits preserve the selected node when two mentions have the same label', () => {
  const first = insertMention({ text: '@ @', mentions: [] }, 0, 1, 'notes', 'Review', 'draft')
  const { draft } = insertMention(first.draft, first.caret, first.caret + 1, 'notes', 'Review', 'final')
  assert.equal(draft.text, '@Review @Review ')
  const remaining = editDraft(draft, '@Review ', 0)
  const prefixed = editDraft(remaining, 'See @Review ', 4)
  assert.deepEqual(prefixed.mentions, [{ id: 'notes', nodeId: 'final', start: 4, end: 11 }])
  assert.deepEqual(editDraft(prefixed, 'See @Reviews ', 12).mentions, [])
})

function referencedGraph() {
  const graph = structuredClone(example)
  graph.nodes[1] = {
    ...graph.nodes[1], title: '@Notes', instruction: 'See @Review',
    mentions: {
      title: [{ id: 'notes', start: 0, end: 6 }],
      instruction: [{ id: 'notes', nodeId: 'draft', start: 4, end: 11 }],
    },
  }
  return graph
}

test('graphs save and reopen with references, rejecting malformed or overlapping ranges', t => {
  const profile = mkdtempSync('.graphit-test-')
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const graph = referencedGraph()
  saveGraph(profile, graph)
  const node = graph.nodes[1]
  const ref = node.mentions!.title![0]
  for (const mentions of [
    null, [], { title: ref }, { title: [ref, ref] }, { title: [{ ...ref, start: 1 }] },
    { title: [{ ...ref, end: 7 }] }, { title: [{ ...ref, nodeId: 42 }] }, { instruction: [ref] },
  ]) {
    assert.throws(() => saveGraph(profile, { title: '', nodes: [{ ...node, mentions }], edges: [] }))
  }
  assert.deepEqual(loadGraph(profile), graph)
})

test('changing a target without changing visible text invalidates the task and its dependents', () => {
  const graph = referencedGraph()
  const progress: Progress[] = graph.nodes.map(({ id }) => ({ nodeId: id, status: 'completed' }))
  const edited = structuredClone(graph)
  const kept = () => progressAfterEdit(graph, edited, progress).map(event => event.nodeId)
  assert.deepEqual(kept(), graph.nodes.map(node => node.id))
  const mentions = edited.nodes[1].mentions!
  mentions.title![0].id = 'other-notes'
  assert.deepEqual(kept(), ['files', 'structure'])
  mentions.title![0].id = 'notes'
  mentions.instruction![0].nodeId = 'final'
  assert.deepEqual(kept(), ['files', 'structure'])
})

test('Quick Chat resolves only selected in-project targets and uses current node data', () => {
  const doc: CanvasDoc = {
    id: 'notes', projectId: 'website', graph: example, activity: [],
    progress: [{ nodeId: 'docs', status: 'completed', output: 'Latest result' }],
  }
  const foreign = { ...doc, id: 'private', projectId: 'reports' }
  const text = '  @Old @Old @Old'
  const mentions = [
    { id: 'notes', nodeId: 'docs', start: 2, end: 6 },
    { id: 'private', nodeId: 'docs', start: 7, end: 11 },
    { id: 'notes', nodeId: 'deleted', start: 12, end: 16 },
  ]
  const prompt = chatPrompt({ text, mentions }, [doc, foreign], 'website')
  assert.match(prompt, /Read the docs/)
  assert.match(prompt, /Latest result/)
  assert.doesNotMatch(prompt, /Map the workspace|private|deleted/)
  assert.equal(chatPrompt({ text, mentions: mentions.slice(1) }, [doc, foreign], 'website'), text.trim())
})

test('canvas and node mentions distinguish proposals from accepted instructions', () => {
  const graph = structuredClone(example)
  const [accepted, pending, rejected] = graph.nodes
  pending.pending = true
  rejected.rejected = true
  const doc = { id: 'notes', projectId: 'website', graph, activity: [], progress: [] }
  const mentions = [
    { id: 'notes', start: 0, end: 6 },
    { id: 'notes', nodeId: pending.id, start: 7, end: 12 },
    { id: 'notes', nodeId: rejected.id, start: 13, end: 19 },
  ]
  const prompt = chatPrompt({ text: '@Notes @Docs @Other', mentions }, [doc], 'website')
  const [canvas, single, other] = JSON.parse(prompt.split('\n').at(-1)!)
  assert.equal(canvas.nodes[0].instruction, accepted.instruction)
  for (const node of [canvas.nodes[1], single.node]) {
    assert.equal(node.pending, true)
    assert.equal(node.proposal, pending.instruction)
    assert.equal(node.instruction, undefined)
  }
  for (const node of [canvas.nodes[2], other.node]) {
    assert.equal(node.rejected, true)
    assert.equal(node.proposal, rejected.instruction)
    assert.equal(node.instruction, undefined)
  }
})

test('Quick Chat distinguishes identical labels without repeating canvas contents', () => {
  const doc = { id: 'notes', projectId: 'website', graph: example, activity: [], progress: [] }
  const text = '  @Same @Same @Same'
  const mentions = [
    { id: 'notes', start: 2, end: 7 },
    { id: 'notes', nodeId: 'docs', start: 8, end: 13 },
    { id: 'notes', start: 14, end: 19 },
  ]
  const prompt = chatPrompt({ text, mentions }, [doc], 'website')
  assert.equal(prompt.match(/Map the workspace/g)?.length, 1)
  const [canvas, node] = JSON.parse(prompt.split('\n').at(-1)!)
  assert.equal(node.node.id, 'docs')
  assert.deepEqual([canvas.start, node.start, canvas.otherOccurrences[0].start], [0, 6, 12])
})
