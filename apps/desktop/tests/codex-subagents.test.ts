// node_modules/.bin/esbuild tests/codex-subagents.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import { createChat, runNode } from '../src/codex'
import type { CodexResponder } from '../src/codex-request'
import type { Activity } from '../src/shared'

// Keep the parent turn open while the mock app server reports work on other threads.
function session(t: TestContext, mode: string, options: {
  respond?: CodexResponder
  config?: { model_provider: string; model_providers: object }
  read?: (threadId: string) => object
} = {}) {
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  t.after(() => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })
  const cwd = process.cwd()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
  let turn = 0
  t.mock.method(childProcess, 'spawn', () => {
    stdin.on('data', chunk => {
      const { id, method, params } = JSON.parse(chunk.toString())
      if (id === undefined || !method) return
      if (method === 'thread/start') return send({ id, result: { thread: { id: 'root' }, cwd,
        modelProvider: options.config?.model_provider } })
      if (method === 'config/read') return send({ id, result: { config: options.config ?? {} } })
      if (method === 'thread/read') return send({ id, ...options.read?.(params.threadId) })
      if (method === 'turn/start') return send({ id, result: { turn: { id: String(++turn), status: 'inProgress' } } })
      send({ id, result: {} })
    })
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough() })
  })
  const rows: Omit<Activity, 'nodeId'>[] = []
  const replies: string[] = []
  const respond = options.respond ?? (async () => assert.fail('Unexpected Codex request'))
  const chat = mode === 'Quick Chat' && createChat(cwd, t.signal, respond, {
    onProgress(event) {
      if (event.kind === 'answer') replies.push(event.text)
      else if ('id' in event) rows.push(event)
    },
  })
  if (chat) t.after(() => chat.close())
  const event = (method: string, params: object) => send({ method, params })
  const parent = (item: object, method = 'item/completed') => event(method, { threadId: 'root', turnId: String(turn), item })
  return {
    rows, replies, event, parent, send,
    start: () => chat ? chat.send('Check changes') : runNode(cwd, 'Check changes', t.signal, respond, {
      onActivity: row => rows.push(row),
    }).then(result => result.output),
    finish() {
      const text = chat ? 'Done' : JSON.stringify({ status: 'completed', output: 'Done', additions: [] })
      parent({ id: 'answer', type: 'agentMessage', phase: 'final_answer', text })
      event('turn/completed', { threadId: 'root', turn: { id: String(turn), status: 'completed' } })
    },
  }
}

const worker = { threadId: 'worker', turnId: 'child' }
const note = { id: 'note', type: 'agentMessage', phase: 'commentary' }

for (const mode of ['node', 'Quick Chat']) {
  test(mode + ' keeps identically named workers separate during streaming, completion and follow-up', async t => {
    const { event, start, parent, rows, finish } = session(t, mode)
    const result = start()
    await drain()
    for (const threadId of ['one', 'two']) {
      event('thread/started', { thread: { id: threadId, parentThreadId: 'root', agentNickname: 'Ada' } })
      event('turn/started', { threadId, turn: { id: 'child', status: 'inProgress', startedAt: 100 } })
      event('item/started', { threadId, turnId: 'child', item: { ...note, text: '' } })
      event('item/agentMessage/delta', { threadId, turnId: 'child', itemId: note.id, delta: 'Checking ' + threadId })
    }
    await drain()
    const ids = ['one', 'two'].map(name => rows.find(row => row.text.endsWith('Checking ' + name))!.subagent!.id)
    assert.notEqual(ids[0], ids[1])
    const latest = (index: number) => rows.findLast(row => row.id === ids[index] && row.subagent?.lifecycle)!
    for (const index of [0, 1]) {
      assert.equal(latest(index).subagent?.name, 'Ada')
      assert.equal(latest(index).subagent?.streaming, true)
      assert.equal(latest(index).startedAt, 100000)
    }
    event('item/completed', { threadId: 'one', turnId: 'child', item: { ...note, text: 'Checking one.' } })
    await drain()
    assert.equal(latest(0).subagent?.state, 'running')
    assert.ok(!latest(0).subagent?.streaming)
    assert.equal(latest(1).subagent?.streaming, true)
    parent({ id: 'finished', type: 'subAgentActivity', agentThreadId: 'one', kind: 'completed' })
    event('turn/completed', { threadId: 'one', turn: { id: 'child', status: 'completed',
      startedAt: 100, completedAt: 102, durationMs: 2150 } })
    await drain()
    assert.equal(latest(0).endedAt, 102150)
    event('turn/started', { threadId: 'one', turn: { id: 'more', status: 'inProgress', startedAt: 105 } })
    await drain()
    assert.equal(latest(0).startedAt, 100000)
    assert.equal(latest(0).endedAt, undefined)
    event('turn/completed', { threadId: 'one', turn: { id: 'more', status: 'failed', startedAt: 105, durationMs: 750 } })
    finish()
    assert.equal(await result, 'Done')
    assert.equal(latest(0).subagent?.state, 'failed')
    assert.equal(latest(0).endedAt, 105750)
    assert.equal(latest(1).subagent?.state, 'stopped')
    assert.ok(!latest(1).subagent?.streaming)
  })

  test(mode + ' shows attributable public subagent progress during work and keeps replies separate', async t => {
    const { start, rows, replies, parent, event, finish } = session(t, mode)
    const result = start()
    await drain()
    parent({ ...note, text: 'Reviewing the app.' })
    event('thread/started', { thread: { id: 'worker', parentThreadId: 'root', agentNickname: 'Ada',
      cwd: process.cwd(), preview: 'private prompt' } })
    event('turn/started', { threadId: 'worker', turn: { id: 'child', status: 'inProgress' } })
    event('item/started', { ...worker, item: { ...note, text: '' } })
    const delta = (text: string) => event('item/agentMessage/delta', { ...worker, itemId: note.id, delta: text })
    delta('Checking the ')
    delta('route.')
    await drain()
    const live = rows.slice()
    delta(' Blocked by a missing fixture. Retrying')
    await drain()
    const blocker = rows.find(row => row.text.includes('Blocked by a missing fixture.'))
    delta(' now.\nBlocked on API_')
    delta('KEY=private credential.\n')
    const update = { ...note, text: 'Checking the route. Blocked by a missing fixture. Retrying now.\nBlocked on API_KEY=private credential.\n' }
    const completed = (item: object) => event('item/completed', { ...worker, item })
    completed(update)
    const report = 'The route now resolves.\n```text\nprivate command output.\n'
    event('item/started', { ...worker, item: { ...note, id: 'report', text: '' } })
    event('item/agentMessage/delta', { ...worker, itemId: 'report', delta: report })
    completed({ ...note, id: 'report', text: report + '```' })
    completed({ id: 'reason', type: 'reasoning', summary: ['private summary'], content: ['private reasoning'] })
    completed({ id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'private instructions' }] })
    completed({ ...note, id: 'hidden', text: 'private moderated', moderation: { moderated: true } })
    completed({ ...note, id: 'json', text: '{"output":"private structured reply"}' })
    completed({ id: 'cmd', type: 'commandExecution', command: 'git diff private', aggregatedOutput: 'private output' })
    completed({ ...note, id: 'answer', phase: 'final_answer', text: 'private worker answer' })
    const patch = { id: 'patch', type: 'fileChange', status: 'completed', changes: [
      { path: 'router.ts', kind: { type: 'update' }, diff: 'private patch' },
    ] }
    completed(patch)
    event('turn/completed', { threadId: 'worker', turn: { id: 'child', status: 'completed', items: [update, patch] } })
    completed({ ...note, id: 'late', text: 'private stale update' })
    event('thread/started', { thread: { id: 'other', parentThreadId: 'another-node', agentNickname: 'Eve',
      cwd: process.cwd() } })
    event('item/completed', { ...worker, threadId: 'other', item: { ...note, text: 'private unrelated update' } })
    event('item/completed', { ...worker, threadId: 'other', item: patch })
    finish()
    assert.equal(await result, 'Done')
    const checking = live.find(row => row.text.includes('Checking the route.'))
    const reviewing = live.find(row => row.text === 'Reviewing the app.')
    assert.ok(checking && reviewing && checking.kind === 'commentary', 'Both updates must appear before completion')
    assert.match(checking.text, /Ada/)
    assert.notEqual(checking.id, reviewing.id)
    assert.ok(blocker && blocker.id === checking.id, 'The entire public message updates the same live entry')
    assert.match(blocker.text, /Ada.*Checking the route\. Blocked by a missing fixture\. Retrying$/)
    const notes = rows.filter(row => row.text.includes('Blocked by a missing fixture.'))
    assert.equal(new Set(notes.map(row => row.id)).size, 1)
    assert.match(notes.at(-1)!.text, /Checking the route\. Blocked by a missing fixture\. Retrying now\./)
    assert.ok(rows.some(row => /Ada.*Blocked on \[redacted\]/s.test(row.text)))
    assert.ok(rows.some(row => /Ada.*The route now resolves\./.test(row.text)))
    const edits = rows.filter(row => row.editedPaths)
    assert.deepEqual(edits.map(row => row.editedPaths), [[join(process.cwd(), 'router.ts')]])
    assert.match(edits[0].text, /Ada.*router\.ts/)
    assert.equal(checking.subagent?.id, edits[0].subagent?.id)
    assert.ok(rows.some(row => row.text.endsWith('Run git diff') && row.subagent?.id === checking.subagent?.id))
    assert.doesNotMatch(rows.map(row => row.text).join('\n'), /private|Eve|```/)
    assert.deepEqual(replies, mode === 'node' ? [] : ['Done'])
  })

  test(mode + ' preserves worker waits and blockers without recording private input', async t => {
    let answer!: (value: unknown) => void
    const { event, send, start, rows, finish } = session(t, mode, {
      respond: async () => new Promise(resolve => { answer = resolve }),
    })
    const result = start()
    await drain()
    const latest = () => rows.findLast(row => row.subagent?.lifecycle)!.subagent!
    const status = (...activeFlags: string[]) => event('thread/status/changed', {
      threadId: 'worker', status: { type: 'active', activeFlags },
    })
    event('turn/started', { threadId: 'worker', turn: { id: 'child', status: 'inProgress', rootTurnId: '1' } })
    status('waitingOnApproval')
    await drain()
    assert.equal(latest().state, 'blocked')
    status()
    send({ method: 'item/tool/requestUserInput', id: 3, params: { ...worker, itemId: 'request',
      questions: [{ id: 'q', question: 'private question', isSecret: true }] } })
    status('waitingOnUserInput')
    await drain()
    assert.equal(latest().state, 'waiting')
    answer({ answers: { q: { answers: ['private answer'] } } })
    await drain()
    assert.equal(latest().state, 'running')
    event('item/completed', { ...worker, item: { ...note, delivery: 'async', questions: [{ title: 'private' }] } })
    event('item/started', { ...worker, item: { id: 'tool', type: 'commandExecution', command: 'npm test' } })
    event('turn/completed', { threadId: 'worker', turn: { id: 'child', status: 'interrupted' } })
    finish()
    assert.equal(await result, 'Done')
    assert.equal(latest().state, 'stopped')
    const messages = rows.filter(row => row.kind === 'commentary' && row.subagent?.id === latest().id)
    assert.deepEqual(messages.map(row => row.text.split(' · ').at(-1)), ['Blocked', 'Waiting for input', 'Requested input'])
    const tool = rows.findLast(row => row.text.endsWith('Run npm test'))
    assert.ok(tool && tool.endedAt !== undefined && tool.subagent?.id === latest().id)
    assert.doesNotMatch(JSON.stringify(rows), /private/)
  })

  test(mode + ' enriches native spawns while protecting credential fragments and unrelated metadata', async t => {
    const credential = 'FixtureCredential'
    const { start, parent, event, finish, rows } = session(t, mode, {
      config: { model_providers: { fixture: { experimental_bearer_token: credential } }, model_provider: 'fixture' },
      read: id => id === 'unavailable' ? { error: { message: 'private error' } } : { result: { thread: { id,
        parentThreadId: id === 'foreign' ? 'other' : 'root', agentNickname: id === 'worker' ? 'Franklin' : credential,
        cwd: process.cwd(), preview: 'private prompt' } } },
    })
    const result = start()
    await drain()
    parent({ id: 'spawn', type: 'collabAgentToolCall', senderThreadId: 'root', tool: 'spawnAgent',
      receiverThreadIds: ['worker', 'foreign', 'unavailable', 'other'], status: 'completed' })
    await drain()
    assert.equal(rows.filter(row => row.subagent?.name === '[redacted]').length, 1)
    event('turn/started', { threadId: 'worker', turn: { id: 'child', status: 'inProgress' } })
    event('item/started', { ...worker, item: { ...note, text: 'Checking ' + credential.slice(0, -1) } })
    event('item/agentMessage/delta', { ...worker, itemId: note.id, delta: credential.slice(-1) })
    event('item/completed', { ...worker, item: { ...note, text: 'Checking ' + credential } })
    event('item/completed', { ...worker, item: { id: 'change', type: 'fileChange', status: 'completed',
      changes: [{ path: credential + '.txt', kind: { type: 'add' }, diff: '+private' }, { path: 'guide.md' }] } })
    finish()
    assert.equal(await result, 'Done')
    const edit = rows.find(row => row.editedPaths)
    assert.equal(edit?.subagent?.name, 'Franklin')
    assert.deepEqual(edit?.editedPaths, [join(process.cwd(), 'guide.md')])
    assert.equal(edit?.subagent?.id, rows[0].subagent?.id)
    assert.doesNotMatch(JSON.stringify(rows), /private|FixtureCred/)
  })

  test(mode + ' reports sparse subagent events without repeating waits or exposing tool payloads', async t => {
    const { start, parent, event, finish, rows } = session(t, mode)
    const result = start()
    await drain()
    // Both protocols can announce a worker on the parent without thread/started.
    function activity(kind: string) {
      const item = { type: 'subAgentActivity', agentThreadId: 'worker', agentPath: '/root/review', kind, id: kind }
      parent(item, 'item/started')
      parent(item)
    }
    activity('started')
    activity('interacted')
    const call = { type: 'collabAgentToolCall', status: 'completed', senderThreadId: 'root',
      receiverThreadIds: ['other-worker'], prompt: 'private prompt', agentsStates: {
        'other-worker': { status: 'running', message: null },
      } }
    parent({ ...call, id: 'spawn', tool: 'spawnAgent', status: 'inProgress', receiverThreadIds: [],
      agentsStates: {} }, 'item/started')
    parent({ ...call, id: 'spawn', tool: 'spawnAgent' })
    for (const [threadId, text] of [['worker', 'Testing the route.'], ['other-worker', 'Updating the guide.']]) {
      event('turn/started', { threadId, turn: { id: 'child', status: 'inProgress' } })
      event('item/completed', { threadId, turnId: 'child', item: { ...note, text } })
      event('item/completed', { threadId, turnId: 'child', item: { ...note, id: 'repeat', text } })
    }
    event('item/completed', { threadId: 'other-worker', turnId: 'child', item: {
      id: 'edit', type: 'fileChange', status: 'completed', changes: [
        { path: 'private/guide.md', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-old\n+private content\n' },
      ],
    } })
    parent({ ...call, id: 'wait', tool: 'wait' })
    parent({ ...call, id: 'again', tool: 'wait' })
    await drain()
    const live = rows.slice()
    event('turn/completed', { threadId: 'worker', turn: { id: 'child', status: 'completed' } })
    activity('completed')
    parent({ ...call, id: 'error', tool: 'wait', agentsStates: {
      'other-worker': { status: 'errored', message: 'private tool payload' },
    } })
    parent({ ...call, id: 'no-receiver', tool: 'spawnAgent', status: 'failed', receiverThreadIds: [], agentsStates: {} })
    finish()
    assert.equal(await result, 'Done')
    assert.equal(live.filter(row => row.status === 'running').length, 2)
    assert.equal(live.filter(row => row.kind === 'commentary').length, 2)
    const review = live.find(row => /review.*Testing the route\./.test(row.text))
    const guide = live.find(row => /subagent.*Updating the guide\./i.test(row.text))
    assert.ok(review && guide, 'Commentary should identify both workers before either finishes')
    assert.notEqual(review.id, guide.id)
    const edit = live.find(row => /subagent.*Edit guide\.md$/i.test(row.text))
    assert.ok(edit && edit.status === 'completed', 'A linked worker can report an edit without a working directory')
    assert.doesNotMatch(JSON.stringify(edit), /review|private/)
    assert.equal(edit.editedPaths, undefined)
    assert.equal(edit.gitEvidence, undefined)
    assert.equal(rows.filter(row => row.status === 'completed' && row.text.includes('review')).length, 1)
    const failures = rows.filter(row => row.status === 'failed' && /subagent/i.test(row.text))
    assert.equal(new Set(failures.map(row => row.id)).size, 2, 'A failed spawn is separate from a worker failure')
    assert.doesNotMatch(rows.map(row => row.text).join('\n'), /private|other-worker|wait/i)
  })
}

test('Quick Chat ignores late subagent packets from a prior message while accepting a fresh turn', async t => {
  const { start, event, rows, finish } = session(t, 'Quick Chat')
  const first = start()
  await drain()
  event('thread/started', { thread: { id: 'worker', parentThreadId: 'root', agentNickname: 'Ada' } })
  event('turn/started', { threadId: 'worker', turn: { id: 'child', status: 'inProgress' } })
  finish()
  await first
  const next = start()
  await drain()
  event('item/completed', { ...worker, item: { ...note, text: 'Stale update' } })
  event('turn/started', { threadId: 'worker', turn: { id: 'late', rootTurnId: '1', status: 'inProgress' } })
  event('item/completed', { ...worker, turnId: 'late', item: { ...note, text: 'Stale turn' } })
  event('turn/started', { threadId: 'worker', turn: { id: 'new', rootTurnId: '2', status: 'inProgress' } })
  event('item/completed', { ...worker, turnId: 'unrelated', item: { ...note, text: 'Stale activity' } })
  event('item/completed', { ...worker, turnId: 'new', item: { ...note, text: 'Checking the new route.' } })
  finish()
  assert.equal(await next, 'Done')
  assert.ok(rows.some(row => /Ada.*Checking the new route\./.test(row.text)))
  assert.equal(new Set(rows.filter(row => row.subagent?.lifecycle).map(row => row.subagent?.id)).size, 2)
  assert.doesNotMatch(JSON.stringify(rows), /Stale/)
})
