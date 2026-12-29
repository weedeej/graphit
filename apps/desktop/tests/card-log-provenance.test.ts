// node_modules/.bin/esbuild tests/card-log-provenance.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { cardActivity, cardSubagents } from '../src/card-activity'
import { LibraryStore } from '../src/library'
import type { Activity, WorkHandoff } from '../src/shared'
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

test('a failed or stopped card keeps its workers until retry without exposing the parent log', t => {
  const { store, open, id } = setup(t)
  const nodeId = 'files'
  const worker = { id: 'review', name: 'Review', state: 'running' } as const
  for (const status of ['failed', 'stopped'] as const) {
    if (status === 'stopped') store.begin(id, { retry: nodeId })
    const dispatch = store.canvas(id).run!.dispatchId
    const attempt = { nodeId, attemptId: status + '-attempt' }
    store.checkpoint(id, { nodeId, status: 'running' }, dispatch)
    assert.equal(cardSubagents(store.canvas(id)).has(nodeId), false)
    store.usage(id, { ...attempt, status: 'running' }, dispatch)
    store.activity(id, { ...attempt, id: 'worker', kind: 'tool', text: 'Review started', status: 'running',
      subagent: { ...worker, lifecycle: true, streaming: true } }, dispatch)
    store.activity(id, { ...attempt, id: 'note', kind: 'commentary', text: 'Reviewing ' + attempt.attemptId,
      subagent: worker }, dispatch)
    assert.equal(cardSubagents(store.canvas(id)).get(nodeId)?.[0].streaming, true)
    store.checkpoint(id, { nodeId, status }, dispatch, { ...attempt, status })
    store.interrupt(id, dispatch)

    const restored = open().canvas(id)
    assert.equal(cardActivity(restored).has(nodeId), false)
    const agents = cardSubagents(restored).get(nodeId)
    assert.deepEqual(agents?.map(agent => [agent.attemptId, agent.state, agent.activity.map(row => row.text)]),
      [[attempt.attemptId, 'stopped', ['Reviewing ' + attempt.attemptId]]])
  }
})

test('a resumed handoff keeps workers from its source and retained steps, replacing abandoned workers', () => {
  const nodeId = 'files'
  const handoff: WorkHandoff = { summary: 'Ready', steps: [
    { focus: 'Check files', status: 'completed', attemptId: 'files-step' },
    { focus: 'Check links', status: 'running', attemptId: 'retry' },
  ] }
  const rows = ['source', 'files-step', 'abandoned', 'retry'].map<Activity>(attemptId => ({
    nodeId, attemptId, id: (attemptId === 'retry' ? 'resume:' : 'first:') + attemptId + ':worker',
    kind: 'tool', text: 'Review', subagent: { id: 'worker', name: 'Review', lifecycle: true, state: 'completed' },
  }))
  const history = {
    activityScope: { start: 0, dispatchId: 'resume' },
    usageAttempts: [
      { nodeId, attemptId: 'source', status: 'completed' as const },
      { nodeId, attemptId: 'files-step', status: 'completed' as const, stepIndex: 0 },
      { nodeId, attemptId: 'abandoned', status: 'failed' as const, stepIndex: 1 },
      { nodeId, attemptId: 'retry', status: 'running' as const, stepIndex: 1 },
    ],
    progress: [{ nodeId, status: 'running' as const, handoff }],
  }
  const workers = (activity: Activity[]) => cardSubagents({ ...history, activity }).get(nodeId)?.map(a => a.attemptId)
  assert.deepEqual(workers(rows.slice(0, -1)), ['source', 'files-step'])
  assert.deepEqual(workers(rows), ['source', 'files-step', 'retry'])
  const compact = rows.map((row, index) => ({ ...row, id: row.id.split(':')[0] + ':worker-' + index }))
  assert.deepEqual(workers(compact), ['source', 'files-step', 'retry'])
})
