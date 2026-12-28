// node_modules/.bin/esbuild tests/graph-edits.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import { editGraph } from '../src/graph-edits'
import { checkGraph } from '../src/graph-store'
import { runOrder } from '../src/plan'
import type { Graph } from '../src/shared'
import { example } from './example.mjs'

test('adding or connecting an upstream task preserves the implicit Start Node of a legacy graph', () => {
  const [first, other] = example.nodes
  const legacy = { title: '', nodes: [first, other], edges: [] }
  const wired = editGraph(legacy, [], { kind: 'connect', source: other.id, target: first.id })
  const added = editGraph(legacy, [], { kind: 'add', x: first.x, y: first.y, port: { id: first.id, outgoing: false } })
  assert.deepEqual(added.graph.edges, [{ source: added.nodeId, target: first.id }])
  assert.ok(added.graph.nodes.at(-1)!.y > first.y)
  for (const { graph } of [wired, added]) {
    checkGraph(graph)
    assert.equal(graph.startId, first.id)
    assert.deepEqual(runOrder(graph), [first])
  }
  const removed = editGraph(added.graph, [], { kind: 'remove', nodeIds: [first.id] }).graph
  checkGraph(removed)
  assert.equal(removed.startId, undefined)
  assert.equal(runOrder(removed)[0].id, other.id)
})

test('a node cannot be stacked at a coordinate that cannot advance', () => {
  const graph = { ...example, nodes: example.nodes.map(n => ({ ...n, y: Number.MAX_VALUE })) }
  assert.throws(() => editGraph(graph, [], { kind: 'add', x: graph.nodes[0].x, y: Number.MAX_VALUE }), /position/)
})

test('text replacements retain unchanged mention targets and clear obsolete detachments', () => {
  const graph = structuredClone(example)
  const node = graph.nodes[0]
  const target = { id: 'notes', nodeId: 'draft' }
  node.title = '@Draft'
  node.instruction = 'See @Draft'
  node.mentions = {
    title: [{ ...target, start: 0, end: 6 }], instruction: [{ ...target, start: 4, end: 10 }],
  }
  node.context = { detachedMentions: [target], excludedPins: ['old'] }
  const change = { kind: 'edit' as const, nodeId: node.id }
  const updated = editGraph(graph, [], { ...change, title: '', instruction: 'Review @Draft' }).graph
  checkGraph(updated)
  assert.deepEqual(updated.nodes[0].mentions, { instruction: [{ ...target, start: 7, end: 13 }] })
  assert.deepEqual(updated.nodes[0].context, node.context)
  const replaced = editGraph(updated, [], { ...change, instruction: 'Review @Drafts' }).graph
  checkGraph(replaced)
  assert.equal(replaced.nodes[0].mentions, undefined)
  assert.deepEqual(replaced.nodes[0].context, { excludedPins: ['old'] })
})

test('removing a task removes its read-only additions and protects required producers', () => {
  const [parent, child] = example.nodes
  const edge = { source: parent.id, target: child.id }
  const addition = { ...parent, id: 'note', additionOf: parent.id }
  const graph: Graph = {
    title: '', nodes: [parent, { ...child, needs: [{ kind: 'source', reason: 'Read the files.', producerIds: [parent.id] }] }, addition],
    edges: [edge, { source: parent.id, target: addition.id }],
  }
  checkGraph(graph)
  assert.throws(() => editGraph(graph, [], { kind: 'edit', nodeId: addition.id, title: 'Test' }), /addition/)
  assert.throws(() => editGraph(graph, [], { kind: 'start', nodeId: addition.id }), /addition/)
  assert.throws(() => editGraph(graph, [], { kind: 'disconnect', ...graph.edges[1] }), /addition/)
  assert.throws(() => editGraph(graph, [], { kind: 'remove', nodeIds: [parent.id] }), /needs/)
  const removed = editGraph(graph, [], { kind: 'remove', nodeIds: [parent.id, child.id] }).graph
  assert.deepEqual(removed, { title: '', nodes: [], edges: [] })
})

test('grouping leaves review decisions intact and rejects stale or overlapping groups', () => {
  const graph = structuredClone(example)
  const [first, second, third] = graph.nodes
  second.rejected = true
  assert.throws(() => editGraph(graph, [], { kind: 'start', nodeId: second.id }), /Accept/)
  third.pending = true
  const stale = { id: 'stale', ids: [first.id, 'removed'], collapsed: false }
  assert.throws(() => editGraph(graph, [stale], { kind: 'ungroup', groupId: stale.id }), /Group not found/)
  const nodeIds = [first.id, second.id]
  const grouped = editGraph(graph, [stale], { kind: 'group', nodeIds })
  assert.deepEqual(grouped.groups, [{ id: grouped.groupId, ids: nodeIds, collapsed: false }])
  assert.equal(grouped.graph.nodes[1].rejected, true)
  assert.equal(grouped.graph.nodes[2].pending, true)
  assert.throws(() => editGraph(graph, grouped.groups!, { kind: 'group', nodeIds: [first.id, third.id] }), /ungrouped/)
})
