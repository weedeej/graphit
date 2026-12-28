// node_modules/.bin/esbuild tests/dependency-trace.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import type { WireStatus } from '../src/connection-status'
import { dependencyTrace } from '../src/dependency-trace'
import { runPath } from '../src/plan'
import type { Edge, Graph, Progress } from '../src/shared'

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

function branchTrace(selectedId: string, right?: Progress['status'], statuses = new Map<Edge, WireStatus>()) {
  const events = new Map<string, Progress>()
  if (right) {
    for (const nodeId of ['start', 'split', 'left']) events.set(nodeId, { nodeId, status: 'completed' })
    events.set('right', { nodeId: 'right', status: right })
  }
  const trace = dependencyTrace(runPath(graph), selectedId, { graph, events, statuses })
  assert.ok(trace)
  return trace
}

test('a parallel join highlights only its outstanding input until it finishes', () => {
  const idle = branchTrace('join')
  for (const id of ['left', 'right', 'split']) {
    assert.equal(idle.nodeClass(id), 'trace-upstream')
    assert.equal(idle.edgeClass(edge(id, 'join')), 'trace-upstream')
  }
  const waiting = branchTrace('join', 'running')
  assert.equal(waiting.nodeClass('right'), 'trace-upstream trace-blocker')
  assert.equal(waiting.edgeClass(edge('right', 'join')), 'trace-upstream trace-blocker')
  for (const id of ['left', 'split']) {
    assert.equal(waiting.nodeClass(id), 'trace-upstream')
    assert.equal(waiting.edgeClass(edge(id, 'join')), 'trace-upstream')
  }
  const ready = branchTrace('join', 'completed')
  assert.equal(ready.nodeClass('right'), 'trace-upstream')
  assert.equal(ready.edgeClass(edge('right', 'join')), 'trace-upstream')
})

test('a blocked descendant traces the failure through the join back to the failed branch', () => {
  const trace = branchTrace('end', 'failed')
  assert.equal(trace.nodeClass('right'), 'trace-upstream trace-blocker')
  assert.equal(trace.edgeClass(edge('right', 'join')), 'trace-upstream trace-blocker')
  assert.equal(trace.edgeClass(edge('join', 'end')), 'trace-upstream trace-blocker')
  assert.equal(trace.edgeClass(edge('left', 'join')), 'trace-upstream')
  assert.equal(trace.edgeClass(edge('split', 'right')), 'trace-upstream')
})

test('a stopped branch traces its failed runtime until the worker resumes', () => {
  const link = graph.edges.find(({ target }) => target === 'right')!
  const failure = { state: 'failed' as const, reasons: new Set(['Connection closed.']) }
  const statuses = new Map<Edge, WireStatus>()
  statuses.set(link, { child: 'right', marks: new Map([['runtimeFailure', failure]]) })
  const stopped = branchTrace('join', 'stopped', statuses)
  assert.equal(stopped.edgeClass(edge('right', 'join')), 'trace-upstream trace-blocker')
  assert.equal(stopped.edgeClass(link), 'trace-upstream trace-blocker')
  assert.equal(stopped.nodeClass('split'), 'trace-upstream')

  const resumed = branchTrace('join', 'running')
  assert.equal(resumed.edgeClass(link), 'trace-upstream')
  assert.equal(resumed.edgeClass(edge('right', 'join')), 'trace-upstream trace-blocker')
})

test('a shared build or restart blocks the join only after its producers finish', () => {
  const link = graph.edges.find(({ source, target }) => source === 'left' && target === 'join')!
  const statuses = new Map<Edge, WireStatus>()
  const anticipated = { state: 'anticipated' as const, reasons: new Set(['Waiting for both producers']) }
  statuses.set(link, { child: 'join', marks: new Map([['restart', anticipated]]) })
  const waiting = branchTrace('join', 'running', statuses)
  assert.equal(waiting.nodeClass('left'), 'trace-upstream')
  assert.equal(waiting.edgeClass(link), 'trace-upstream')
  assert.equal(waiting.edgeClass(edge('right', 'join')), 'trace-upstream trace-blocker')

  for (const [kind, state] of [['build', 'building'], ['restart', 'restarting']] as const) {
    statuses.set(link, { child: 'join', marks: new Map([[kind, { state, reasons: new Set([state]) }]]) })
    const trace = branchTrace('join', 'completed', statuses)
    assert.equal(trace.nodeClass('left'), 'trace-upstream')
    assert.equal(trace.edgeClass(link), 'trace-upstream trace-blocker')
    assert.equal(trace.edgeClass(edge('right', 'join')), 'trace-upstream')
  }
  statuses.clear()
  assert.equal(branchTrace('join', 'completed', statuses).edgeClass(link), 'trace-upstream')
})

test('selecting a join blocked by a rejection singles out the rejected input before a run', () => {
  const blocked: Graph = {
    ...graph,
    nodes: graph.nodes.map(node => node.id === 'right' ? { ...node, rejected: true } : node),
  }
  const trace = dependencyTrace(runPath(blocked), 'join', { graph: blocked, events: new Map(), statuses: new Map() })
  assert.ok(trace)
  assert.equal(trace.nodeClass('right'), 'trace-blocker')
  assert.equal(trace.edgeClass(edge('right', 'join')), 'trace-blocker')
  assert.equal(trace.edgeClass(edge('left', 'join')), 'trace-unrelated')
})
