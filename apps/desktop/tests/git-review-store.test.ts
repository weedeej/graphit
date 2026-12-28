// node_modules/.bin/esbuild tests/git-review-store.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { GitReviewFile } from '../src/git-types'
import { LibraryStore } from '../src/library'
import { seedExample } from './example.mjs'

test('Git review survives a restart only for its canvas, node, checkout, file and Git group', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-review-store-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  seedExample(root, root)
  const store = new LibraryStore(root)
  const { id, projectId, graph } = store.canvas(store.data.activeId)
  const [first, second] = graph.nodes
  const other = store.newCanvas(projectId)
  store.edit(other.id, graph)
  const file: GitReviewFile = { root, path: 'links.md', group: 'unstaged', branch: 'main', head: null }
  const review = { snapshot: 'before', accepted: ['overview'], comments: [{ line: 5, text: 'Keep this link' }] }
  const updated = { ...review, snapshot: 'after' }
  const target = store.nodeGit(id, first.id)
  target.save(file, review)
  target.save(file, updated)
  store.nodeGit(id, second.id).save(file, review)

  const reopened = new LibraryStore(root)
  const saved = reopened.nodeGit(id, first.id)
  assert.deepEqual(saved.review(file), updated)
  assert.deepEqual(reopened.nodeGit(id, second.id).review(file), review)
  assert.equal(reopened.nodeGit(other.id, first.id).review(file), undefined)
  assert.equal(saved.review({ ...file, root: join(root, 'linked') }), undefined)
  assert.equal(saved.review({ ...file, path: 'header.md' }), undefined)
  assert.equal(saved.review({ ...file, group: 'staged' }), undefined)

  reopened.edit(id, { ...graph, nodes: [second], edges: [] })
  assert.throws(() => saved.save(file, review), /Unknown node/)
  reopened.edit(id, graph)
  assert.equal(reopened.nodeGit(id, first.id).review(file), undefined)
  assert.deepEqual(reopened.nodeGit(id, second.id).review(file), review)
})
