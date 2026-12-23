// Run from the project root: node_modules/.bin/esbuild tests/codex-activity.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { runNode } from '../src/codex'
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
  const result = runNode(process.cwd(), 'Check status', new AbortController().signal,
    async () => assert.fail('Unexpected prompt'), update => {
      updates.push(update)
      if (update.status === 'running') ready()
    })

  await running
  assert.deepEqual(updates, [
    { id: 'note', kind: 'commentary', text: 'Checking' },
    { id: 'note', kind: 'commentary', text: 'Checking the tree.' },
    { id: 'cmd', kind: 'tool', text: 'Run git status', status: 'running' },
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
  assert.deepEqual(updates.slice(3), [{ id: 'cmd', kind: 'tool', text: 'Run git status', status: 'failed' }])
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
