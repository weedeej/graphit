// Run from the project root: node_modules/.bin/esbuild tests/runner.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { runGraph } from '../src/runner'
import type { Graph, Progress, UsageAttempt } from '../src/shared'

test('usage stays with each attempt and extra work stays out of downstream results', async t => {
  const startedAt = Date.now()
  let now = startedAt
  t.mock.method(Date, 'now', () => now)
  const graph: Graph = {
    title: 'Changes',
    nodes: ['first', 'separate', 'next', 'previous'].map(id => ({
      id, title: id, instruction: 'Do ' + id, x: 0, y: 0,
      ...(id === 'previous' && { additionOf: 'first' }),
    })),
    edges: [{ source: 'first', target: 'next' }, { source: 'first', target: 'previous' }],
  }
  const addition = { title: 'Keyboard support', description: 'Added navigation by arrow keys.' }
  const results = [
    { status: 'completed', output: 'Done', nodeId: 'separate', additions: [
      { ...addition, title: '  Keyboard  support ', nodeId: 'separate' }, addition,
      null, { title: ' ', description: 'Missing title' }, { title: 'Invalid', description: 0 },
    ] },
    { status: 'failed', output: 'Blocked after editing', additions: [addition] },
  ]
  const prompts: { graphPosition: unknown; otherUserNodes: unknown[]; upstream: unknown[] }[] = []
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  t.after(() => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })

  // Emulate the Codex app server locally, with no account or executable required.
  t.mock.method(childProcess, 'spawn', () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const reply = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
    const threadId = 'test'
    stdin.on('data', chunk => {
      const { id, method, params } = JSON.parse(chunk.toString())
      if (id === undefined) return
      const responses: Record<string, object> = {
        'account/read': { account: {} },
        'config/read': { config: {} },
        'thread/start': {
          thread: { id: threadId }, cwd: process.cwd(), sandbox: { type: 'workspaceWrite', networkAccess: false },
        },
      }
      reply({ id, result: responses[method] ?? {} })
      if (method !== 'turn/start') return
      prompts.push(JSON.parse(params.input[0].text))
      now++
      if (results[0]?.status !== 'failed') {
        reply({ method: 'thread/tokenUsage/updated', params: { threadId, tokenUsage: { total: { inputTokens: 42 } } } })
      }
      if (!results.length) return
      const item = { type: 'agentMessage', text: JSON.stringify(results.shift()) }
      reply({ method: 'item/completed', params: { threadId, item } })
      reply({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } })
    })
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough() })
  })

  const usage: UsageAttempt[] = []
  const progress: Progress[] = []
  await runGraph(graph, process.cwd(), event => progress.push(event), new AbortController().signal,
    async () => assert.fail('Unexpected Codex request'), { onUsage: attempt => usage.push(attempt) })
  const first = usage.filter(event => event.nodeId === 'first')
  const next = usage.filter(event => event.nodeId === 'next')
  assert.equal(first[0].status, 'running')
  assert.ok(first.some(event => event.status === 'running' && event.inputTokens === 42))
  assert.equal(first.at(-1)?.status, 'completed')
  assert.equal(first.at(-1)?.inputTokens, 42)
  assert.equal(next.at(-1)?.status, 'failed')
  assert.equal(next.at(-1)?.inputTokens, undefined)
  assert.ok(first.every(event => event.attemptId === first[0].attemptId))
  assert.ok(next.every(event => event.attemptId === next[0].attemptId))
  assert.notEqual(first[0].attemptId, next[0].attemptId)
  assert.ok(first.every(event => event.startedAt === startedAt))
  assert.ok(next.every(event => event.startedAt === startedAt + 1))
  assert.ok(usage.every(event => event.status !== 'running' || event.endedAt === undefined))
  assert.equal(first.at(-1)?.endedAt, startedAt + 1)
  assert.equal(next.at(-1)?.endedAt, startedAt + 2)
  assert.deepEqual(progress, [
    { nodeId: 'first', status: 'running', startedAt },
    { nodeId: 'first', status: 'completed', output: 'Done', additions: [addition], startedAt, endedAt: startedAt + 1 },
    { nodeId: 'next', status: 'running', startedAt: startedAt + 1 },
    { nodeId: 'next', status: 'failed', output: 'Blocked after editing', additions: [addition],
      startedAt: startedAt + 1, endedAt: startedAt + 2 },
  ])
  assert.deepEqual(prompts[0].graphPosition, {
    startId: 'first', parents: [], siblings: [], children: ['next'],
  })
  assert.deepEqual(prompts[0].otherUserNodes, [
    { id: 'separate', title: 'separate', parents: null },
    { id: 'next', title: 'next', parents: ['first'] },
  ])
  assert.deepEqual(prompts[0].upstream, [])
  assert.deepEqual(prompts[1].graphPosition, {
    startId: 'first', parents: ['first'], siblings: [], children: [],
  })
  assert.deepEqual(prompts[1].upstream, [{ id: 'first', title: 'first', direct: true, output: 'Done' }])

  const retry = new AbortController()
  const retried: UsageAttempt[] = []
  const retryProgress: Progress[] = []
  const retryStart = ++now
  await runGraph(graph, process.cwd(), e => retryProgress.push(e), retry.signal, async () => assert.fail('Unexpected Codex request'), {
    mode: { retry: 'next' }, progress: progress.filter(event => event.status !== 'running'),
    onUsage(event) {
      retried.push(event)
      if (event.inputTokens !== undefined) retry.abort()
    },
  })
  assert.notEqual(retried[0].attemptId, next[0].attemptId)
  assert.equal(retried.at(-1)?.nodeId, 'next')
  assert.equal(retried.at(-1)?.status, 'stopped')
  assert.equal(retried.at(-1)?.inputTokens, 42)
  assert.equal(retried.at(-1)?.startedAt, retryStart)
  assert.equal(retried.at(-1)?.endedAt, now)
  assert.deepEqual(retryProgress, [
    { nodeId: 'next', status: 'running', startedAt: retryStart },
    { nodeId: 'next', status: 'stopped', startedAt: retryStart, endedAt: now },
  ])
})
