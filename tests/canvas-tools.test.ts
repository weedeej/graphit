// node_modules/.bin/esbuild tests/canvas-tools.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import { LiveCanvases } from '../src/live-canvases'
import { proposedGraph, reviewedGraph } from '../src/proposals'
import type { CanvasDoc } from '../src/shared'

const proposal = {
  title: 'Release',
  nodes: [
    { id: 'draft', title: 'Draft', instruction: 'Draft the release notes.' },
    { id: 'review', title: 'Review', instruction: 'Check the draft against the changelog.' },
  ],
  edges: [{ source: 'draft', target: 'review' }],
}

test('proposing without a reference grants no read, steer or approval access to the new canvas', async () => {
  const docs: CanvasDoc[] = []
  const live = new LiveCanvases(() => docs, () => assert.fail(), (projectId, input) => {
    const doc = { id: 'release', projectId, graph: proposedGraph(input), progress: [], activity: [] }
    docs.push(doc)
    return doc
  })
  const call = live.forMentions('website', [])!
  assert.deepEqual(await call('graphit_propose_canvas', proposal), {
    canvasId: 'release', title: 'Release', status: 'pending',
  })
  assert.equal(docs[0].projectId, 'website')
  const target = { canvasId: 'release', nodeId: docs[0].graph.startId! }
  await assert.rejects(call('graphit_canvas_progress', target), /unavailable/)
  await assert.rejects(call('graphit_steer_node', { ...target, message: 'Start' }), /unavailable/)
  await assert.rejects(call('graphit_approve_canvas', target))
  await assert.rejects(call('graphit_propose_canvas', { ...proposal, projectId: 'other' }))
  assert.equal(docs.length, 1)
  assert.ok(docs[0].graph.nodes.every(node => node.pending))
})

test('referenced progress distinguishes proposals from accepted nodes as the developer reviews them', async () => {
  const doc = { id: 'release', projectId: 'website', graph: proposedGraph(proposal), progress: [], activity: [] }
  const live = new LiveCanvases(() => [doc], () => assert.fail())
  const call = live.forMentions('website', [{ id: doc.id, start: 0, end: 8 }])!
  async function statuses() {
    const result = await call('graphit_canvas_progress', { canvasId: doc.id }) as {
      nodes: { status: string; canSteer: boolean }[]
    }
    return result.nodes.map(node => [node.status, node.canSteer])
  }
  assert.deepEqual(await statuses(), [['pending', false], ['pending', false]])
  doc.graph = reviewedGraph(doc.graph, 'accept', doc.graph.startId)
  assert.deepEqual(await statuses(), [['idle', false], ['pending', false]])
  doc.graph = reviewedGraph(doc.graph, 'reject')
  assert.deepEqual(await statuses(), [['idle', false], ['rejected', false]])
})
