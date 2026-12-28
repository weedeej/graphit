// Run from the project root: node_modules/.bin/esbuild tests/additions.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import test from 'node:test'
import { withAdditions } from '../src/additions'
import { checkGraph, loadGraph, saveGraph } from '../src/graph-store'
import { arrangeGraph, height, width } from '../src/layout'
import { executionOrder, taskGraph } from '../src/plan'
import type { Graph } from '../src/shared'
import { example } from './example.mjs'

const report = { title: 'Link checker', description: 'Added a script to catch broken links.' }

function assertSeparated({ nodes }: Graph) {
  for (const [index, node] of nodes.entries()) {
    for (const other of nodes.slice(0, index)) {
      assert.ok(Math.abs(node.x - other.x) >= width || Math.abs(node.y - other.y) >= height,
        `${node.title} overlaps ${other.title}`)
    }
  }
}

test('an addition persists with its origin without changing the task graph or execution order', t => {
  const profile = mkdtempSync('.graphit-test-')
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const graph = withAdditions(example, 'files', [report, report])
  saveGraph(profile, graph)
  const saved = loadGraph(profile)!
  assert.equal(saved.nodes.length, example.nodes.length + 1)
  const card = saved.nodes.at(-1)!
  assert.equal(card.title, report.title)
  assert.equal(card.instruction, report.description)
  assert.equal(card.additionOf, 'files')
  assert.deepEqual(saved.edges.at(-1), { source: 'files', target: card.id })
  assert.deepEqual(taskGraph(saved), example)
  assert.deepEqual(executionOrder(saved), executionOrder(example))
  assert.equal(withAdditions(saved, 'files', [report]), saved)
  const repeated = { title: 'LINK  Checker', description: 'Added a script\nto catch broken links.' }
  assert.equal(withAdditions(saved, 'files', [repeated]), saved)
  assert.equal(withAdditions(saved, 'missing', [report]), saved)
  assert.equal(withAdditions(saved, card.id, [report]), saved)
  assert.equal(withAdditions(saved, 'docs', [report]).nodes.length, saved.nodes.length + 1)
})

test('new additions avoid existing cards and stay connected through Clean graph', () => {
  const initial = structuredClone(example)
  const graph = withAdditions(initial, 'files', [
    report, { title: 'Spelling', description: 'Fixed typos in the documentation.' },
  ])
  assert.deepEqual(initial, example)
  assert.deepEqual(taskGraph(graph), initial)
  assert.equal(graph.nodes.length, initial.nodes.length + 2)
  assertSeparated(graph)
  const cleaned = arrangeGraph(graph)
  assertSeparated(cleaned)
  assert.deepEqual(cleaned.edges, graph.edges)
  for (const card of cleaned.nodes.slice(initial.nodes.length)) {
    const source = cleaned.nodes.find(node => node.id === card.additionOf)!
    assert.ok(card.x >= source.x + width)
  }
})

test('a saved or runnable graph must connect additions only to their origin', () => {
  const graph = withAdditions(example, 'files', [report])
  const id = graph.nodes.at(-1)!.id
  for (const edges of [
    example.edges,
    [...example.edges, { source: 'docs', target: id }],
    [...graph.edges, { source: 'docs', target: id }],
    [...graph.edges, { source: id, target: 'docs' }],
  ]) {
    assert.throws(() => checkGraph({ ...graph, edges }))
    assert.throws(() => executionOrder({ ...graph, edges }))
  }
})
