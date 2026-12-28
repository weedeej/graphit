// node_modules/.bin/esbuild tests/card-log-provenance.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { cardActivity } from '../src/card-activity'
import { LibraryStore } from '../src/library'
import { seedExample } from './example.mjs'

function setup(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-card-log-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  seedExample(profile, profile)
  const open = () => new LibraryStore(profile)
  const store = open()
  const id = store.data.activeId
  store.begin(id, 'run')
  return { store, open, id, dispatchId: store.canvas(id).run!.dispatchId }
}

test('cards with only steering or a reply retain their own entries after completion and a sibling retry', t => {
  const { store, open, id, dispatchId } = setup(t)
  store.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Mapped.' }, dispatchId)
  const docs = { nodeId: 'docs', attemptId: 'read' }
  const structure = { nodeId: 'structure', attemptId: 'inspect' }
  for (const attempt of [docs, structure]) {
    store.checkpoint(id, { nodeId: attempt.nodeId, status: 'running' }, dispatchId)
    store.usage(id, { ...attempt, status: 'running' }, dispatchId)
  }
  const guidance = store.activity(id, { nodeId: 'docs', kind: 'steer', id: 'user', text: 'Read the guide.' }, dispatchId)
  const reply = store.activity(id, { nodeId: 'structure', kind: 'prompt-reply', id: 'answer', text: '' }, dispatchId)
  const peer = store.activity(id, { nodeId: 'docs', kind: 'steer', id: 'peer', sender: 'Structure', text: 'Check paths.' }, dispatchId)
  for (const attempt of [docs, structure]) {
    store.checkpoint(id, { nodeId: attempt.nodeId, status: 'completed', output: 'Checked.' }, dispatchId,
      { ...attempt, status: 'completed' })
  }
  store.checkpoint(id, { nodeId: 'overview', status: 'completed', output: 'Ready.' }, dispatchId)
  store.interrupt(id, dispatchId)

  const finished = cardActivity({ ...store.canvas(id), run: undefined })
  assert.deepEqual(finished.get('docs'), [guidance, peer])
  assert.deepEqual(finished.get('structure'), [reply])
  const restored = open()
  restored.begin(id, { retry: 'docs' })
  const retry = cardActivity(restored.canvas(id))
  assert.equal(retry.has('docs'), false)
  assert.deepEqual(retry.get('structure'), [reply])
})

test('a handoff summary carries its step attempt without changing worker or step marker IDs', t => {
  const { store, id, dispatchId } = setup(t)
  const nodeId = 'files'
  store.usage(id, { nodeId, attemptId: 'guide', stepIndex: 0, status: 'running' }, dispatchId)
  const step = { nodeId, kind: 'tool' as const, id: 'guide', text: 'Check the guide.' }
  store.activity(id, { ...step, status: 'running' }, dispatchId)
  store.activity(id, { nodeId, kind: 'commentary', id: 'guide:item', text: 'Reading.' }, dispatchId)
  store.activity(id, { ...step, status: 'completed' }, dispatchId)
  store.activity(id, { nodeId, kind: 'commentary', id: 'output', text: 'Guide checked.' }, dispatchId)
  assert.deepEqual(store.canvas(id).activity.map(item => item.id), [
    dispatchId + ':guide', dispatchId + ':guide:item', dispatchId + ':guide:output',
  ])
})
