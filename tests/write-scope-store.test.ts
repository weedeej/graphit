// node_modules/.bin/esbuild tests/write-scope-store.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadGraph, saveGraph } from '../src/graph-store'
import { progressAfterEdit, progressForRun } from '../src/plan'
import { checkProposalEdit } from '../src/proposals'
import { example, type Progress } from '../src/shared'

function scopedDocs(writeScope: string[]) {
  return { ...example, nodes: example.nodes.map(node => node.id === 'docs' ? { ...node, writeScope } : node) }
}

test('explicit paths, no writes and undeclared scopes survive saving and malformed edits', t => {
  const profile = mkdtempSync(join(tmpdir(), 'graphit-write-scope-'))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const graph = structuredClone(scopedDocs(['docs', join(profile, 'notes.md')]))
  graph.nodes[0].writeScope = []
  saveGraph(profile, graph)
  for (const writeScope of [null, 'docs', {}, [''], ['  '], ['a\0b'], [42], new Array(1)]) {
    const nodes = [{ ...graph.nodes[0], writeScope }, ...graph.nodes.slice(1)]
    assert.throws(() => saveGraph(profile, { ...graph, nodes }), /Invalid Graphit graph/)
  }
  assert.deepEqual(loadGraph(profile), graph)
})

test('resume keeps reordered scopes and drops only changed tasks and their dependents', () => {
  const done: Progress[] = example.nodes.map(({ id }) => ({ nodeId: id, status: 'completed', output: id }))
  const paths = scopedDocs(['docs', 'notes.md'])
  assert.deepEqual(progressAfterEdit(paths, scopedDocs(['notes.md', 'docs']), done), done)
  const readOnly = scopedDocs([])
  for (const [before, after] of [
    [paths, scopedDocs(['docs', 'other.md'])], [paths, readOnly], [example, readOnly], [readOnly, example],
  ]) {
    const progress = progressAfterEdit(before, after, done)
    assert.deepEqual(progressForRun(after, progress, 'resume').map(event => event.nodeId), ['files', 'structure'])
  }
})

test('during review only reviewed nodes can have their scope edited', () => {
  const before = structuredClone(example)
  before.nodes[0].pending = true
  const after = structuredClone(before)
  after.nodes[1].writeScope = []
  checkProposalEdit(before, after)
  after.nodes[0].writeScope = ['docs']
  assert.throws(() => checkProposalEdit(before, after), /Review pending nodes/)
})
