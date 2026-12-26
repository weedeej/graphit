// node_modules/.bin/esbuild tests/dependency-trace.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import { dependencyTrace } from '../src/dependency-trace'
import { runPath } from '../src/plan'
import type { Graph } from '../src/shared'

const task = (id: string) => ({ id, title: id, instruction: id, x: 0, y: 0 })
const edge = (source: string, target: string) => ({ source, target })
const graph: Graph = {
  title: 'Split and join',
  startId: 'start',
  nodes: ['start', 'split', 'left', 'right', 'join', 'end'].map(task),
  edges: [
    edge('start', 'split'), edge('split', 'left'), edge('split', 'right'),
    edge('left', 'join'), edge('right', 'join'), edge('split', 'join'), edge('join', 'end'),
  ],
}

test('selection traces inputs and dependents through every step on the selected branch', () => {
  const trace = dependencyTrace(runPath(graph), 'left')
  assert.ok(trace)
  assert.equal(trace.nodeClass('start'), 'trace-upstream')
  assert.equal(trace.nodeClass('split'), 'trace-upstream')
  assert.equal(trace.nodeClass('left'), undefined)
  assert.equal(trace.nodeClass('join'), 'trace-downstream')
  assert.equal(trace.nodeClass('end'), 'trace-downstream')
  assert.equal(trace.edgeClass(edge('start', 'split')), 'trace-upstream')
  assert.equal(trace.edgeClass(edge('split', 'left')), 'trace-upstream')
  assert.equal(trace.edgeClass(edge('left', 'join')), 'trace-downstream')
  assert.equal(trace.edgeClass(edge('join', 'end')), 'trace-downstream')
})

test('sibling and bypass paths stay soft until the join is selected, and deselection clears the trace', () => {
  const path = runPath(graph)
  const left = dependencyTrace(path, 'left')
  const join = dependencyTrace(path, 'join')
  assert.ok(left && join)
  assert.equal(left.nodeClass('right'), 'trace-unrelated')
  assert.equal(join.nodeClass('right'), 'trace-upstream')
  for (const link of [edge('split', 'right'), edge('right', 'join'), edge('split', 'join')]) {
    assert.equal(left.edgeClass(link), 'trace-unrelated')
    assert.equal(join.edgeClass(link), 'trace-upstream')
  }
  assert.equal(dependencyTrace(path, undefined), undefined)
})

test('tasks before Start, rejected or blocked tasks and reported additions never become live dependencies', () => {
  const path = runPath({
    ...graph,
    startId: 'split',
    nodes: [
      ...graph.nodes.map(node => node.id === 'right' ? { ...node, rejected: true as const } : node),
      { ...task('addition'), additionOf: 'split' },
    ],
    edges: [...graph.edges, edge('split', 'addition')],
  })
  const trace = dependencyTrace(path, 'split')
  assert.ok(trace)
  assert.equal(trace.nodeClass('left'), 'trace-downstream')
  for (const id of ['start', 'right', 'join', 'end', 'addition']) {
    assert.equal(trace.nodeClass(id), 'trace-unrelated', id)
    assert.equal(dependencyTrace(path, id), undefined, id)
  }
  for (const link of [edge('start', 'split'), edge('split', 'right'), edge('left', 'join'), edge('split', 'addition')]) {
    assert.equal(trace.edgeClass(link), 'trace-unrelated')
  }
})
