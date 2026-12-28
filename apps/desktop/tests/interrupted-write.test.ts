// node_modules/.bin/esbuild tests/interrupted-write.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { seedExample } from './example.mjs'
import { assertUnavailableCanvas } from './unavailable-canvas'

function setup(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-interrupted-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  seedExample(profile, profile)
  const open = () => new LibraryStore(profile)
  const store = open()
  const id = store.data.activeId
  const path = join(profile, 'canvases', id, 'canvas.json')
  store.begin(id, 'run')
  store.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'File list' })
  return { store, id, path, profile, open }
}

test('reopening after an interrupted write keeps the committed result and settles usage once', t => {
  const { store, id, path, open } = setup(t)
  const attempt = { attemptId: 'docs-attempt', nodeId: 'docs', inputTokens: 15 }
  store.checkpoint(id, { nodeId: 'docs', status: 'running' })
  store.usage(id, { ...attempt, status: 'running' })
  writeFileSync(path + '.tmp', '{"progress":[')
  const recovered = open().canvas(id)
  assert.deepEqual(recovered.progress.map(p => [p.nodeId, p.status, p.output]), [
    ['files', 'completed', 'File list'], ['docs', 'stopped', undefined],
  ])
  assert.deepEqual(recovered.usageAttempts, [{ ...attempt, status: 'stopped' }])
  assert.deepEqual(open().canvas(id), recovered)
})

test('an uncommitted document cannot replace a stopped checkpoint or conceal a damaged canvas', t => {
  const { store, id, path, open, profile } = setup(t)
  const earlier = readFileSync(path, 'utf8')
  store.checkpoint(id, { nodeId: 'docs', status: 'running' })
  store.stop(id)
  const stopped = readFileSync(path, 'utf8')
  writeFileSync(path + '.tmp', earlier)
  const restored = open().canvas(id)
  assert.equal(restored.run?.status, 'stopped')
  assert.equal(restored.progress.at(-1)?.status, 'stopped')
  assert.equal(readFileSync(path, 'utf8'), stopped)
  writeFileSync(path, '{')
  assertUnavailableCanvas(profile, id)
  assert.equal(readFileSync(path, 'utf8'), '{')
  assert.equal(readFileSync(path + '.tmp', 'utf8'), earlier)
})

test('a blocked checkpoint write preserves the committed result and a retry records usage once', t => {
  const { store, id, path, open } = setup(t)
  const saved = structuredClone(store.canvas(id))
  const committed = readFileSync(path, 'utf8')
  const next = { nodeId: 'docs', status: 'completed' as const, output: 'Summary' }
  const usage = { nodeId: 'docs', attemptId: 'summary', status: 'completed' as const, outputTokens: 7 }
  mkdirSync(path + '.tmp')
  assert.throws(() => store.checkpoint(id, next, saved.run!.dispatchId, usage))
  assert.deepEqual(store.canvas(id), saved)
  assert.equal(readFileSync(path, 'utf8'), committed)
  rmdirSync(path + '.tmp')
  const restored = open()
  assert.deepEqual(restored.canvas(id).progress, saved.progress)
  restored.begin(id, 'resume')
  restored.checkpoint(id, next, restored.canvas(id).run!.dispatchId, usage)
  const retried = open().canvas(id)
  assert.equal(retried.progress.at(-1)?.output, 'Summary')
  assert.deepEqual(retried.usageAttempts, [usage])
})

test('a leftover temporary link cannot overwrite another saved canvas', t => {
  const { store, id, path, profile, open } = setup(t)
  const other = store.newCanvas(store.canvas(id).projectId)
  const otherPath = join(profile, 'canvases', other.id, 'canvas.json')
  linkSync(otherPath, path + '.tmp')
  store.checkpoint(id, { nodeId: 'docs', status: 'completed', output: 'Summary' })
  const restored = open()
  assert.deepEqual(restored.canvas(other.id), other)
  assert.equal(restored.canvas(id).progress.at(-1)?.output, 'Summary')
})
