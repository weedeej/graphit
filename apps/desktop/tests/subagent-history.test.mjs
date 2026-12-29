// node --test tests/subagent-history.test.mjs
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { isolatedHost } from './external-mcp-host.mjs'

// Only the Codex executable is replaced. Both workers reuse the same nickname,
// turn and item IDs, and a node retry repeats the entire protocol transcript.
function appServer() {
  const send = packet => console.log(JSON.stringify(packet))
  const event = (threadId, method, data, id) => send({ id, method, params: {
    threadId, turnId: threadId === 'root' ? 'parent' : 'child', ...data,
  } })
  const note = { id: 'note', type: 'agentMessage', phase: 'commentary' }
  const item = (thread, entry) => event(thread, 'item/completed', { item: entry })
  const start = (thread, startedAt) => {
    send({ method: 'thread/started', params: { thread: {
      id: thread, parentThreadId: 'root', agentNickname: 'Ada', cwd: process.cwd(), preview: 'hidden-fixture prompt',
    } } })
    event(thread, 'turn/started', { turn: { id: 'child', status: 'inProgress', startedAt } })
  }
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({ id, result: { thread: { id: 'root' }, cwd: process.cwd() } })
    if (method === 'turn/start') {
      send({ id, result: { turn: { id: 'parent', status: 'inProgress' } } })
      start('writer', 1_740_000_000)
      start('reviewer', 1_740_000_001)
      item('writer', { ...note, text: 'Updating the guide.' })
      item('writer', { id: 'reason', type: 'reasoning', summary: ['hidden-fixture summary'] })
      event('reviewer', 'item/started', { item: { ...note, text: '' } })
      event('reviewer', 'item/agentMessage/delta', { itemId: note.id, delta: 'Checking the draft.' })
      return event('writer', 'item/tool/requestUserInput', {
        itemId: 'question', questions: [{ id: 'topic', question: 'Which section?' }],
      }, 'ask')
    }
    if (id !== 'ask') return send({ id, result: {} })
    item('reviewer', { ...note, text: 'Checking the draft.\nAPI_KEY=hidden-fixture' })
    const command = { id: 'work', type: 'commandExecution', command: 'git diff hidden-fixture',
      startedAtMs: 1_740_000_002_250 }
    event('reviewer', 'item/started', { item: { ...command, status: 'inProgress' } })
    item('reviewer', { ...command, status: 'failed', durationMs: 375, aggregatedOutput: 'hidden-fixture output' })
    event('reviewer', 'turn/completed', { turn: { id: 'child', status: 'failed', completedAt: 1_740_000_003 } })
    item('writer', { id: 'work', type: 'fileChange', status: 'completed',
      changes: [{ path: 'guide.md', kind: { type: 'update' }, diff: 'hidden-fixture patch' }] })
    event('writer', 'turn/completed', { turn: { id: 'child', status: 'completed', completedAt: 1_740_000_005 } })
    const text = JSON.stringify({ status: 'completed', output: 'Guide updated', additions: [] })
    item('root', { ...note, phase: 'final_answer', text })
    event('root', 'turn/completed', { turn: { id: 'parent', status: 'completed' } })
  })
}

test('same-name workers keep independent logs and timing through input, retry and desktop restart', async t => {
  const host = isolatedHost()
  const previous = process.env.GRAPHIT_CODEX
  t.after(async () => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
    await host.close()
  })
  process.env.GRAPHIT_CODEX = process.execPath
  const { desktop } = host
  const { projects: [project] } = desktop.snapshot()
  writeFileSync(join(project.folder, 'app-server'), '(' + appServer.toString() + ')()')
  const { graph, id } = await desktop.newCanvas(project.id)
  const [node] = graph.nodes
  node.instruction = 'Update and review the guide.'
  const canvas = () => host.desktop.snapshot().canvases.find(doc => doc.id === id)
  const notifications = []
  desktop.subscribe((kind, row, canvasId) => {
    if (kind === 'activity' && canvasId === id) notifications.push(row)
  })
  const prompt = () => desktop.snapshot().live.prompts[0]
  const lifecycle = rows => rows.filter(row => row.subagent?.lifecycle)
  const first = desktop.run(graph, id, 'run')
  await t.waitFor(() => assert.equal(prompt()?.nodeId, node.id), { timeout: 30_000 })
  const question = prompt()
  const live = canvas()
  const workers = lifecycle(live.activity)
  assert.deepEqual(workers.map(row => row.subagent.name), ['Ada', 'Ada'])
  const writer = workers.find(row => row.subagent.state === 'waiting')
  const reviewer = workers.find(row => row.subagent.state === 'running')
  assert.ok(writer && reviewer)
  assert.notEqual(writer.subagent.id, reviewer.subagent.id)
  assert.ok(!writer.subagent.streaming && reviewer.subagent.streaming)
  assert.equal(writer.startedAt, 1_740_000_000_000)
  assert.equal(reviewer.startedAt, 1_740_000_001_000)
  assert.ok(workers.every(row => row.endedAt === undefined))
  const owner = (rows, pattern) => rows.find(row => pattern.test(row.text))?.subagent?.id
  assert.equal(owner(live.activity, /Updating the guide/), writer.subagent.id)
  assert.equal(owner(live.activity, /Checking the draft/), reviewer.subagent.id)
  await desktop.answerPrompt(question.id, question.attemptId, { action: 'send', values: { topic: 'hidden-fixture answer' } })
  assert.equal((await first).status, 'completed')
  const done = canvas()
  const request = done.activity.find(row => row.kind === 'commentary' && row.subagent?.state === 'waiting')
  assert.equal(request?.subagent.id, writer.subagent.id)
  assert.equal(owner(done.activity, /Checking the draft/), reviewer.subagent.id)
  for (const [before, after] of [[live.run, done.run], [live.progress[0], done.progress[0]],
    [live.usageAttempts[0], done.usageAttempts[0]]]) {
    assert.ok(Number.isFinite(before.startedAt) && before.endedAt === undefined)
    assert.equal(after.startedAt, before.startedAt)
    assert.ok(after.endedAt >= after.startedAt)
  }
  assert.equal(done.progress[0].output, 'Guide updated')
  for (const [worker, state, end] of [[writer, 'completed', 1_740_000_005_000], [reviewer, 'failed', 1_740_000_003_000]]) {
    const result = lifecycle(done.activity).find(row => row.id === worker.id)
    assert.equal(result.subagent.id, worker.subagent.id)
    assert.equal(result.subagent.state, state)
    assert.ok(!result.subagent.streaming)
    assert.equal(result.startedAt, worker.startedAt)
    assert.equal(result.endedAt, end)
  }
  const edit = done.activity.find(row => row.editedPaths)
  assert.equal(edit.subagent.id, writer.subagent.id)
  assert.deepEqual(edit.editedPaths, [join(project.folder, 'guide.md')])
  const command = done.activity.find(row => /git diff/.test(row.text))
  assert.equal(command.subagent.id, reviewer.subagent.id)
  assert.equal(command.status, 'failed')
  assert.equal(command.startedAt, 1_740_000_002_250)
  assert.equal(command.endedAt - command.startedAt, 375)
  assert.ok(notifications.some(row => row.id === command.id && row.status === 'running' &&
    row.startedAt === command.startedAt && row.endedAt === undefined))

  const retry = desktop.run(done.graph, id, { retry: node.id })
  await t.waitFor(() => assert.equal(prompt()?.nodeId, node.id), { timeout: 30_000 })
  const retryId = prompt().attemptId
  assert.notEqual(retryId, question.attemptId)
  await desktop.stop(id)
  assert.equal((await retry).status, 'stopped')
  const stopped = canvas()
  const previousWorkers = done.activity.filter(row => row.subagent)
  assert.ok(previousWorkers.every(row => row.nodeId === node.id && row.attemptId === question.attemptId))
  assert.deepEqual(stopped.activity.filter(row => row.subagent && row.attemptId === question.attemptId), previousWorkers)
  const retried = lifecycle(stopped.activity).filter(row => row.attemptId === retryId)
  assert.equal(retried.length, workers.length)
  assert.equal(new Set(lifecycle(stopped.activity).map(row => row.subagent.id)).size, workers.length + retried.length)
  assert.ok(retried.every(row => row.subagent.state === 'stopped' && !row.subagent.streaming && row.endedAt >= row.startedAt))
  host.restart()
  const reopened = canvas()
  // The saved JSON omits optional fields whose live value is undefined.
  const history = ({ activity, usageAttempts, progress, run: { startedAt, endedAt } }) =>
    ({ activity, usageAttempts, progress, startedAt, endedAt })
  assert.deepEqual(history(reopened), JSON.parse(JSON.stringify(history(stopped))))
  assert.doesNotMatch(JSON.stringify([notifications, reopened.activity]), /hidden-fixture/)
})
