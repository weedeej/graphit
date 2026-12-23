// Run from the project root: node_modules/.bin/esbuild tests/layout.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import { arrangeGraph, height, width } from '../src/layout'

test('cleaning separates independent groups and leaves the direct connection clear', () => {
  const graph = {
    title: 'Review',
    nodes: ['end', 'other', 'via', 'solo', 'start', 'next', 'note'].map(id => ({
      id, title: id.toUpperCase(), instruction: 'Check ' + id, x: 0, y: 0,
    })),
    edges: [
      { source: 'start', target: 'end' }, { source: 'start', target: 'via' },
      { source: 'via', target: 'end' }, { source: 'other', target: 'next' },
    ],
  }
  const cleaned = arrangeGraph(structuredClone(graph))
  const { nodes } = cleaned
  assert.deepEqual({ ...cleaned, nodes: nodes.map(node => ({ ...node, x: 0, y: 0 })) }, graph)
  for (const [i, node] of nodes.entries()) {
    for (const other of nodes.slice(0, i)) {
      assert.ok(Math.abs(node.x - other.x) >= width || Math.abs(node.y - other.y) >= height,
        `${node.id} overlaps ${other.id}`)
    }
  }
  const { end, other, via, start, next } = Object.fromEntries(nodes.map(node => [node.id, node]))
  assert.ok(start.x + width <= via.x && via.x + width <= end.x)
  assert.ok(other.x + width <= next.x)
  assert.ok(via.y >= Math.max(start.y, end.y) + height || via.y + height <= Math.min(start.y, end.y))
  assert.deepEqual(arrangeGraph(structuredClone(cleaned)), cleaned)
})
