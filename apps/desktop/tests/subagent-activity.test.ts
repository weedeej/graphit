// node_modules/.bin/esbuild tests/subagent-activity.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Activity, Subagent } from '../src/shared'
import { elapsedMs, subagentActivity, subagentKey } from '../src/subagent-activity'

const worker: Subagent = { id: 'worker', name: 'Review', state: 'running' }
const start: Activity = {
  nodeId: 'node', attemptId: 'attempt', id: 'dispatch:attempt:worker', kind: 'tool',
  text: 'Subagent Review · Started', status: 'running', startedAt: 100,
  subagent: { ...worker, lifecycle: true, streaming: true },
}

test('same-name workers keep their own public log, stream and clock as selection survives a rename', () => {
  const peer = { ...worker, id: 'peer' }
  const note: Activity = {
    nodeId: 'node', attemptId: 'attempt', id: 'dispatch:attempt:turn:note', kind: 'commentary',
    subagent: worker, text: 'Subagent Review · Checking the route.',
  }
  const rows: Activity[] = [
    start,
    { ...start, id: 'dispatch:attempt:peer', subagent: { ...peer, lifecycle: true }, startedAt: 200 },
    note,
    { ...note, id: 'parent', subagent: undefined, text: 'Subagent Review · Only the parent said this.' },
    { ...note, id: 'peer-note', subagent: peer, text: 'Subagent Review · Checking links.' },
    { ...note, id: 'edit', kind: 'tool', text: 'Subagent Review · Edit route.ts', startedAt: 300, endedAt: 350,
      status: 'completed', editedPaths: ['/private/route.ts'],
      gitEvidence: [{ path: '/private/route.ts', oldStart: 1, newStart: 1, digest: 'private' }] },
  ]
  const [selected, other] = subagentActivity(rows).values()
  assert.equal(selected.key, subagentKey(note))
  assert.equal(selected.streaming, true)
  assert.equal(other.streaming, false)
  assert.equal(elapsedMs(selected, 400), 300)
  assert.equal(elapsedMs(other, 400), 200)
  assert.deepEqual(other.activity.map(row => row.text), ['Checking links.'])

  const refreshed = subagentActivity([{ ...start, endedAt: 400, status: 'completed',
    subagent: { ...worker, lifecycle: true, name: 'Routes', state: 'completed' } }, ...rows.slice(1)])
  const done = refreshed.get(selected.key)!
  assert.equal(done.name, 'Routes')
  assert.equal(done.streaming, false)
  assert.equal(done.label, 'Completed')
  assert.equal(elapsedMs(done, 500), 300)
  assert.deepEqual(done.activity.map(row => row.text), ['Checking the route.', 'Edit route.ts'])
  assert.equal(done.activity[1].status, 'completed')
  assert.equal(elapsedMs(done.activity[1]), 50)
  assert.doesNotMatch(JSON.stringify(done), /private/)
  assert.equal(note.text, 'Subagent Review · Checking the route.')
})

test('requests and blockers retain the state at the time of the note after work resumes', () => {
  const note = { nodeId: start.nodeId, attemptId: start.attemptId, kind: 'commentary' as const }
  const [agent] = subagentActivity([
    { ...start, subagent: { ...worker, lifecycle: true } },
    { ...note, id: 'update', text: 'Checking.', subagent: { ...worker, streaming: true } },
    { ...note, id: 'question', text: 'Requested input', subagent: { ...worker, state: 'waiting' } },
    { ...note, id: 'approval', text: 'Requested input', subagent: { ...worker, state: 'blocked' } },
  ]).values()
  assert.deepEqual(agent.activity.map(row => row.state), ['running', 'waiting', 'blocked'])
  assert.equal(agent.state, 'running')
  assert.equal(agent.streaming, false)
  assert.ok(agent.activity.every(row => !('streaming' in row)))
})

test('a shared worker ID stays separate across nodes and retries, even with missing lifecycle data', () => {
  const retry = { ...start, attemptId: 'retry', id: 'new:retry:worker' }
  const another = { ...retry, nodeId: 'other' }
  const rows = subagentActivity([
    start, { ...retry, id: 'note', kind: 'commentary', text: 'Checking again.', subagent: worker },
    retry, another, { ...start, id: 'old', subagent: undefined },
    { ...start, id: 'orphan', attemptId: 'unknown', subagent: worker },
  ])
  assert.deepEqual([...rows.values()].map(agent => [agent.nodeId, agent.attemptId, agent.activity.map(row => row.text)]), [
    ['node', 'attempt', []], ['node', 'retry', ['Checking again.']], ['other', 'retry', []],
  ])
})

test('Quick Chat clocks continue during waits and blocks without implying streaming', () => {
  const { nodeId, ...chat } = start
  for (const [state, label, active] of [
    ['running', 'In progress', true], ['waiting', 'Waiting for input', true], ['blocked', 'Blocked', true],
    ['completed', 'Completed', false], ['failed', 'Failed', false], ['stopped', 'Stopped', false],
  ] as const) {
    const [agent] = subagentActivity([{ ...chat, subagent: { ...worker, lifecycle: true, state } }]).values()
    assert.equal(agent.label, label)
    assert.equal(agent.streaming, false)
    assert.equal(elapsedMs(agent, agent.active ? 250 : undefined), active ? 150 : undefined)
  }
})

test('elapsed time requires a valid start and a known end or explicit live clock', () => {
  assert.equal(elapsedMs({}, 100), undefined)
  assert.equal(elapsedMs({ startedAt: 20 }), undefined)
  assert.equal(elapsedMs({ startedAt: 20, endedAt: 10 }), undefined)
  assert.equal(elapsedMs({ startedAt: NaN, endedAt: 20 }), undefined)
  assert.equal(elapsedMs({ startedAt: -1, endedAt: 20 }), undefined)
  assert.equal(elapsedMs({ startedAt: 10, endedAt: Infinity }, 20), undefined)
  assert.equal(elapsedMs({ startedAt: 0, endedAt: 0 }, 50), 0)
})
