// Run from the project root: node_modules/.bin/esbuild tests/codex-activity.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createChat, runNode } from '../src/codex'
import { activityFeed } from '../src/codex-activity'
import type { Activity } from '../src/shared'

type Entry = Omit<Activity, 'nodeId'>

test('a node streams public updates before completion and keeps the final result separate', async t => {
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  t.after(() => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
  const event = (method: string, params: object) => send({ method, params: { threadId: 'root', turnId: 'turn', ...params } })
  const note = { id: 'note', type: 'agentMessage', phase: 'commentary', text: '' }
  const command = { id: 'cmd', type: 'commandExecution', command: 'pwsh.exe -Command "git status --short"' }
  t.mock.method(childProcess, 'spawn', () => {
    stdin.on('data', chunk => {
      const { method, id } = JSON.parse(chunk.toString())
      if (id === undefined) return
      const result = method === 'thread/start' ? { thread: { id: 'root' }, cwd: process.cwd() } : {}
      send({ id, result })
      if (method !== 'turn/start') return
      event('item/started', { item: note })
      event('item/agentMessage/delta', { itemId: 'note', delta: 'Checking' })
      event('item/agentMessage/delta', { itemId: 'note', delta: ' the tree.' })
      event('item/completed', { item: { ...note, text: 'Checking the tree.' } })
      event('item/completed', { threadId: 'other', item: { ...note, id: 'other', text: 'Unrelated update' } })
      event('item/started', { item: { ...command, status: 'inProgress' } })
    })
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough() })
  })

  const updates: Entry[] = []
  let ready!: () => void
  const running = new Promise<void>(resolve => { ready = resolve })
  const before = Date.now()
  const result = runNode(process.cwd(), 'Check status', new AbortController().signal,
    async () => assert.fail('Unexpected prompt'), {
      onActivity(update) {
        updates.push(update)
        if (update.status === 'running') ready()
      },
    })

  await running
  const startedAt = updates.at(-1)?.startedAt
  assert.ok(startedAt !== undefined && startedAt >= before && startedAt <= Date.now())
  assert.deepEqual(updates, [
    { id: 'note', kind: 'commentary', text: 'Checking' },
    { id: 'note', kind: 'commentary', text: 'Checking the tree.' },
    { id: 'cmd', kind: 'tool', text: 'Run git status', status: 'running', startedAt },
  ])
  event('item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'private output' })
  event('item/completed', { item: { ...command, status: 'failed', exitCode: 1, aggregatedOutput: 'private output' } })
  const final = { ...note, id: 'final', phase: 'final_answer' }
  const answer = { status: 'failed', output: 'Command failed', additions: [] }
  event('item/started', { item: final })
  event('item/agentMessage/delta', { itemId: 'final', delta: JSON.stringify(answer) })
  event('item/completed', { item: { ...final, text: JSON.stringify(answer) } })
  event('turn/completed', { turn: { status: 'completed' } })
  assert.deepEqual(await result, answer)
  const endedAt = updates.at(-1)?.endedAt
  assert.ok(endedAt !== undefined && endedAt >= startedAt && endedAt <= Date.now())
  assert.deepEqual(updates.slice(3), [{ id: 'cmd', kind: 'tool', text: 'Run git status', status: 'failed', startedAt, endedAt }])
})

test('tool timers follow the reported lifecycle and omit unknown durations from older summaries', () => {
  const rows = new Map<string, Entry>()
  const notify = activityFeed(entry => rows.set(entry.id, entry))
  const patch = { type: 'fileChange', id: 'patch', changes: [{ path: 'task.ts' }] }
  notify('item/started', { item: { ...patch, startedAtMs: 1050 } })
  notify('item/fileChange/patchUpdated', { itemId: patch.id, changes: patch.changes })
  assert.equal(rows.get(patch.id)?.startedAt, 1050)
  assert.equal(rows.get(patch.id)?.endedAt, undefined)
  const edit = { ...patch, status: 'completed', completedAtMs: 2190 }
  const command = { type: 'commandExecution', id: 'cmd', command: 'npm test' }
  notify('item/completed', { item: edit }, { cwd: process.cwd() })
  notify('item/fileChange/patchUpdated', { itemId: patch.id, changes: [] })
  notify('item/completed', { item: { ...command, exitCode: 1 } })
  notify('turn/completed', { turn: { items: [
    { ...patch, status: 'inProgress', changes: [] }, { ...command, durationMs: 240, completedAtMs: 2430 },
    { ...command, id: 'legacy' },
    { type: 'agentMessage', id: 'note', phase: 'commentary', text: 'Finished.', startedAtMs: 1234, completedAtMs: 3456 },
  ] } }, { cwd: process.cwd() })
  assert.deepEqual([...rows.values()].map(({ id, startedAt, endedAt }) => [id, startedAt, endedAt]), [
    ['patch', 1050, 2190], ['cmd', 2190, 2430], ['legacy', undefined, undefined], ['note', undefined, undefined],
  ])
  assert.equal(rows.get(command.id)?.status, 'failed')
  assert.deepEqual(rows.get(patch.id)?.editedPaths, [join(process.cwd(), 'task.ts')])
})

test('reported tool times correct receipt times without replacing observed outcomes', () => {
  const rows = new Map<string, Entry>()
  const notify = activityFeed(entry => rows.set(entry.id, entry))
  const command = { type: 'commandExecution', id: 'check', command: 'git status', startedAtMs: 1000 }
  notify('item/started', { item: command })
  notify('item/completed', { item: { ...command, exitCode: 1 } })
  notify('turn/completed', { turn: { items: [{ ...command, completedAtMs: 1340 }] } })
  assert.deepEqual(rows.get(command.id), {
    id: 'check', kind: 'tool', text: 'Run git status', status: 'failed', startedAt: 1000, endedAt: 1340,
  })
  notify('item/completed', { item: { type: 'webSearch', id: 'search', durationMs: 37 } })
  const search = rows.get('search')!
  assert.ok(search.startedAt !== undefined && search.endedAt !== undefined)
  assert.equal(search.endedAt - search.startedAt, 37)
})

test('tool summaries omit arguments, terminal output, file contents and private messages', () => {
  const updates: Entry[] = []
  const notify = activityFeed(update => updates.push(update))
  const completed = (item: object) => notify('item/completed', { item: { id: String(updates.length), type: '', ...item } })
  completed({ type: 'reasoning', summary: ['private rationale'] })
  completed({ type: 'userMessage', content: [{ text: 'private input' }] })
  completed({ type: 'agentMessage', phase: null, text: 'unclassified result' })
  completed({ type: 'agentMessage', phase: 'commentary', text: 'OPENAI_API_KEY=private' })
  completed({ type: 'commandExecution', command: 'curl --header "Authorization: Bearer private"' })
  completed({ type: 'webSearch', query: 'private query' })
  completed({ type: 'mcpToolCall', server: 'browser', tool: 'click', arguments: { password: 'private' } })
  completed({ type: 'fileChange', changes: [{ kind: { type: 'update' }, path: 'src/page.ts', diff: 'private diff' }] })
  assert.deepEqual(updates.map(row => row.text), ['[redacted]', 'Run curl', 'Search the web', 'browser · click', 'Edit page.ts'])
  assert.ok(updates.filter(row => row.kind === 'tool').every(row => row.status === 'completed'))
})

test('worker logs retain public prose and tool state, excluding secrets, private payloads and withdrawn messages', () => {
  const updates: Entry[] = []
  const notify = activityFeed(entry => updates.push(entry))
  const threadId = 'private-worker-id'
  const source = { cwd: process.cwd(), workerTurn: 'private-turn', rootThread: 'root' }
  notify('thread/started', { thread: { id: threadId, parentThreadId: 'root', agentNickname: 'Ada' } }, source)
  const comment = { type: 'agentMessage', phase: 'commentary', id: 'message' }
  notify('item/started', { threadId, item: comment }, source)
  const delta = (delta: string) => notify('item/agentMessage/delta', { threadId, itemId: comment.id, delta }, source)
  delta('Reading the')
  assert.equal(updates.at(-1)?.text, 'Subagent Ada · Reading the')
  delta(' docs. The examples look good.')
  notify('item/completed', { threadId, item: comment }, source)
  assert.equal(updates.at(-1)?.text, 'Subagent Ada · Reading the docs. The examples look good.')
  notify('item/started', { threadId, item: { ...comment, id: 'url' } }, source)
  for (const part of ['https://user:private', '@example.org/file']) {
    notify('item/agentMessage/delta', { threadId, itemId: 'url', delta: part }, source)
  }
  notify('item/completed', { threadId, item: { ...comment, id: 'url' } }, source)
  const patch = { id: 'edits', type: 'fileChange', changes: [
    { path: 'task.ts' }, { path: 'task.test.ts', kind: { type: 'add' } },
  ] }
  notify('item/started', { threadId, item: patch }, source)
  const proposal = updates.at(-1)!
  assert.equal(proposal.text, 'Subagent Ada · Edit files')
  assert.equal(proposal.editedPaths, undefined)
  notify('item/completed', { threadId, item: { ...patch, status: 'completed' } }, source)
  const confirmed = updates.at(-1)!
  assert.equal(confirmed.id, proposal.id)
  assert.equal(confirmed.text, 'Subagent Ada · Edit task.ts, Add task.test.ts')
  assert.deepEqual(confirmed.editedPaths, patch.changes.map(change => join(process.cwd(), change.path)))
  const tool = { id: 'test', type: 'commandExecution', command: 'npm test -- private', startedAtMs: 1550 }
  notify('item/started', { threadId, item: tool }, source)
  const running = updates.at(-1)!
  assert.equal(running.text, 'Subagent Ada · Run npm test')
  assert.equal(running.status, 'running')
  const confirmation = { ...comment, id: 'confirmation', text: 'Test completed.' }
  notify('item/completed', { threadId, item: confirmation }, source)
  const withdrawn = updates.at(-1)!
  notify('turn/completed', { threadId, turn: { status: 'interrupted', items: [
    { ...confirmation, moderation: { moderated: true } },
    { ...comment, id: 'answer', phase: 'final_answer', delivery: 'async', text: 'private answer' },
    { ...comment, id: 'secret-note', text: 'API_KEY=\nprivate value' },
    { ...comment, id: 'ask', delivery: 'async', questions: [{}], text: 'private request' },
    { id: 'patch', type: 'fileChange', status: 'completed', changes: [{ path: 'token=private' }] },
    { id: 'secret', type: 'mcpToolCall', tool: 'ghp_private' },
  ] } }, source)
  assert.equal(updates.findLast(entry => entry.id === withdrawn.id)?.text, '')
  const stopped = updates.findLast(entry => entry.id === running.id)!
  assert.equal(stopped.status, undefined)
  assert.equal(stopped.startedAt, 1550)
  assert.ok(stopped.endedAt && stopped.endedAt >= stopped.startedAt)
  assert.equal(new Set(updates.map(row => row.subagent?.id)).size, 1)
  assert.equal(updates.filter(entry => entry.text.includes('Requested input')).length, 1)
  assert.equal(updates.at(-1)?.subagent?.state, 'stopped')
  assert.doesNotMatch(JSON.stringify(updates), /private/)
})

test('only successful file changes supply edit evidence', () => {
  const updates: Entry[] = []
  const notify = activityFeed(update => updates.push(update))
  const changes = [{ path: join(process.cwd(), 'proposed.ts'), kind: { type: 'add' } }]
  const item = { id: 'patch', type: 'fileChange', changes }
  notify('item/started', { item })
  notify('item/fileChange/patchUpdated', { itemId: item.id, changes })
  notify('item/fileChange/requestApproval', { itemId: item.id, changes })
  notify('item/completed', { item: { ...item, status: 'completed', changes: [] } })
  for (const status of ['failed', 'declined', 'interrupted', 'inProgress', undefined]) {
    notify('item/completed', { item: { ...item, id: String(status), status } })
  }
  notify('item/completed', { item: { ...item, id: 'cmd', type: 'commandExecution', status: 'completed',
    command: 'touch proposed.ts' } })
  assert.ok(updates.every(row => !row.editedPaths))
})

for (const mode of ['node', 'Quick Chat']) {
  test(mode + ' records edit paths from the reporting thread and keeps colliding worker edits separate', async t => {
    const previous = process.env.GRAPHIT_CODEX
    process.env.GRAPHIT_CODEX = process.execPath
    const controller = new AbortController()
    t.after(() => {
      controller.abort()
      if (previous === undefined) delete process.env.GRAPHIT_CODEX
      else process.env.GRAPHIT_CODEX = previous
    })
    const cwd = join(process.cwd(), 'project')
    const workerCwd = join(process.cwd(), 'linked worktree')
    const absolute = join(workerCwd, 'deleted.ts')
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
    const event = (method: string, params: object) => send({ method, params: { threadId: 'root', turnId: 'turn', ...params } })
    const patch = { id: 'edit', type: 'fileChange', status: 'completed', changes: [
      { path: 'src/page.ts', kind: { type: 'update', move_path: 'new/page.ts' }, diff: 'private' },
    ] }
    t.mock.method(childProcess, 'spawn', () => {
      stdin.on('data', chunk => {
        const { method, id } = JSON.parse(chunk.toString())
        if (id === undefined) return
        send({ id, result: method === 'thread/start' ? { thread: { id: 'root' }, cwd } : {} })
        if (method !== 'turn/start') return
        event('item/completed', { item: patch })
        event('thread/started', { thread: { id: 'worker', cwd: workerCwd } })
        event('item/completed', { threadId: 'worker', item: patch })
        event('turn/completed', { threadId: 'worker', turn: { id: 'turn', items: [patch] } })
        event('item/completed', { threadId: 'worker', item: { ...patch, id: 'stale' } })
        event('item/completed', { threadId: 'other', item: { ...patch, id: 'unknown' } })
        event('item/completed', { threadId: 'other', item: { ...patch, id: 'failed', status: 'failed' } })
        event('turn/completed', { threadId: 'other', turn: { id: 'turn', items: [{ ...patch, changes: [
          { path: 'unknown/page.ts', kind: { type: 'add' } }, { path: absolute, kind: { type: 'delete' } },
        ] }] } })
        const text = mode === 'node' ? JSON.stringify({ status: 'completed', output: 'Done', additions: [] }) : 'Done'
        event('item/completed', { item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text } })
        event('turn/completed', { turn: { id: 'turn', status: 'completed', items: [patch, {
          ...patch, id: 'summary', changes: [{ path: 'old.ts', kind: { type: 'update', movePath: '../new.ts' } }],
        }] } })
      })
      return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough() })
    })
    const edits: Entry[] = []
    const respond = async () => assert.fail('Unexpected Codex request')
    const record = (item: Entry) => edits.push(item)
    if (mode === 'node') {
      const result = await runNode(cwd, 'Edit', controller.signal, respond, { onActivity: record })
      assert.equal(result.output, 'Done')
    } else {
      const chat = createChat(cwd, controller.signal, respond, {
        onProgress: event => { if (event.kind === 'tool') record(event) },
      })
      assert.equal(await chat.send('Edit'), 'Done')
      chat.close()
    }
    assert.deepEqual(edits.map(item => item.editedPaths), [
      [join(cwd, 'src/page.ts'), join(cwd, 'new/page.ts')],
      [join(workerCwd, 'src/page.ts'), join(workerCwd, 'new/page.ts')],
      [absolute],
      [join(cwd, 'old.ts'), join(cwd, '../new.ts')],
    ])
    assert.equal(new Set(edits.map(item => item.id)).size, edits.length)
    assert.ok(edits.every(item => item.status === 'completed' && !item.text.includes(process.cwd())))
    assert.doesNotMatch(JSON.stringify(edits), /private/)
  })
}
