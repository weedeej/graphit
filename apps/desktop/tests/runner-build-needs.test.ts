// node_modules/.bin/esbuild tests/runner-build-needs.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import type { BuildBackend, BuildDecision, VerifiedBuild } from '../src/build-needs'
import type { ChildNeed } from '../src/child-needs'
import { runGraph } from '../src/runner'
import type { Graph, Progress, UsageAttempt } from '../src/shared'

const source = { kind: 'source', producerIds: ['edit'], reason: 'Read the changes.' } satisfies ChildNeed
const artifact = { ...source, kind: 'artifact', target: 'preview', reason: 'Check the preview.' } satisfies ChildNeed
const runtime = { ...artifact, kind: 'runtime', target: 'navigation' } satisfies ChildNeed
const target = { target: 'preview', inputKey: 'updated', packaged: false }
const verified: VerifiedBuild = { ...target, capabilities: ['navigation'], path: 'interim/preview' }
const saved: Progress[] = [{ nodeId: 'edit', status: 'completed', output: 'Edited' }]

function task(id: string, ...needs: ChildNeed[]) {
  return { id, title: id, instruction: 'Run ' + id, needs, x: 0, y: 0 }
}

function setup(t: TestContext, graph: Graph) {
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  const controller = new AbortController()
  t.after(() => {
    controller.abort()
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })
  const turns: string[] = []
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
    const threadId = 'thread'
    stdin.on('data', chunk => {
      const { id, method, params } = JSON.parse(chunk.toString())
      if (id === undefined) return
      if (method === 'thread/start') return send({ id, result: { cwd: process.cwd(), thread: { id: threadId } } })
      send({ id, result: {} })
      if (method !== 'turn/start') return
      turns.push(JSON.parse(params.input[0].text).currentNode.id)
      const text = JSON.stringify({ status: 'completed', output: 'Done', additions: [] })
      send({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text } } })
      send({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } })
    })
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: () => stdout.end() })
  })
  const events: Progress[] = []
  const usage: UsageAttempt[] = []
  const decisions: BuildDecision[][] = []
  const run = (buildBackend?: BuildBackend, progress?: Progress[]) => runGraph(graph, process.cwd(),
    event => events.push(event), controller.signal, async () => assert.fail('Unexpected provider request'), {
      mode: progress ? 'resume' : 'run', progress, buildBackend,
      onBuildDecisions: snapshot => decisions.push(structuredClone(snapshot)),
      onUsage: attempt => usage.push(attempt),
    })
  return { run, turns, events, usage, decisions, controller, spawn }
}

test('Resume runs project checks and their dependents without rebuilding the app or repeating the producer', async t => {
  const { run, turns, events, usage, decisions, spawn } = setup(t, {
    title: 'Review',
    nodes: [task('edit'), task('review', source), task('preview', artifact, runtime), task('report')],
    edges: [
      { source: 'edit', target: 'review' }, { source: 'edit', target: 'preview' },
      { source: 'preview', target: 'report' },
    ],
  })
  await run(undefined, saved)
  const pending = ['review', 'preview', 'report']
  assert.deepEqual(new Set(turns), new Set(pending))
  assert.equal(spawn.mock.callCount(), pending.length)
  assert.deepEqual(new Set(usage.map(item => item.nodeId)), new Set(pending))
  assert.deepEqual(new Set(events.filter(event => event.status === 'completed').map(item => item.nodeId)), new Set(pending))
  assert.deepEqual(decisions.at(-1)?.filter(item => item.childId === 'preview').map(item => [item.need, item.state]), [
    [artifact, 'declared'], [runtime, 'declared'],
  ])
})

test('siblings wait for every producer and share a verified build before either starts', async t => {
  const need = { ...artifact, producerIds: ['edit', 'style'] }
  const { run, events, turns, decisions } = setup(t, {
    title: 'Preview',
    nodes: [task('edit'), task('style'), task('inspect', need), task('check', need)],
    edges: [
      { source: 'edit', target: 'style' },
      ...['inspect', 'check'].flatMap(child => need.producerIds.map(id => ({ source: id, target: child }))),
    ],
  })
  const built: string[] = []
  let ready = false
  await run({
    loaded: () => false,
    inspect: async () => ({ target, verified: ready ? verified : undefined }),
    async build(request) {
      assert.deepEqual(events.filter(item => item.status === 'completed').map(item => item.nodeId), ['edit', 'style'])
      built.push(request.target)
      await drain()
      assert.deepEqual(turns, ['edit', 'style'])
      ready = true
    },
  })
  assert.deepEqual(built, ['preview'])
  assert.deepEqual(turns.toSorted(), ['check', 'edit', 'inspect', 'style'])
  for (const child of ['inspect', 'check']) {
    const decision = decisions.at(-1)?.find(item => item.childId === child)
    assert.equal(decision?.state, 'satisfied')
    assert.deepEqual(decision?.build, verified)
  }
})

test('a verified replacement confirms a restart but only a live capability admits the child on resume', async t => {
  const { run, turns, usage, decisions } = setup(t, {
    title: 'Runtime', nodes: [task('edit'), task('preview', runtime)], edges: [{ source: 'edit', target: 'preview' }],
  })
  let loaded = false
  const backend: BuildBackend = {
    loaded: capability => loaded && capability === runtime.target,
    inspect: async () => ({ target, verified }),
    build: async () => assert.fail('Replacement already verified'),
  }
  await run(backend)
  assert.equal(decisions[0][0].state, 'anticipated')
  assert.equal(decisions.at(-1)?.[0].state, 'confirmed')
  assert.deepEqual(turns, ['edit'])
  assert.ok(usage.every(item => item.nodeId === 'edit'))
  loaded = true
  await run(backend, saved)
  assert.equal(decisions.at(-1)?.[0].state, 'satisfied')
  assert.deepEqual(turns, ['edit', 'preview'])
})

test('a child rechecks live capabilities after its producer finishes before publishing progress or charging', async t => {
  const { run, decisions, events, usage, turns } = setup(t, {
    title: 'Check',
    nodes: [task('edit'), task('preview', runtime)],
    edges: [{ source: 'edit', target: 'preview' }],
  })
  await run({
    loaded: () => !events.some(event => event.nodeId === 'edit' && event.status === 'completed'),
    inspect: async () => ({ target, verified }),
    build: async () => assert.fail('Replacement already verified'),
  })
  assert.equal(decisions[0][0].state, 'satisfied')
  assert.equal(decisions.at(-1)?.[0].state, 'confirmed')
  assert.deepEqual(turns, ['edit'])
  assert.ok(events.every(event => event.nodeId === 'edit'))
  assert.ok(usage.every(attempt => attempt.nodeId === 'edit'))
})

test('a capability lost while fulfilling another need holds the whole child before dispatch', async t => {
  const { run, decisions, events, usage, spawn } = setup(t, {
    title: 'Preview',
    nodes: [task('edit'), task('preview', runtime, artifact)],
    edges: [{ source: 'edit', target: 'preview' }],
  })
  let built = false
  await run({
    loaded: () => !built,
    inspect: async () => ({ target, verified: built ? verified : undefined }),
    async build() { built = true },
  }, saved)
  const final = decisions.at(-1)!
  assert.equal(final.find(item => item.need.kind === 'artifact')?.state, 'satisfied')
  assert.equal(final.find(item => item.need.kind === 'runtime')?.state, 'confirmed')
  assert.equal(spawn.mock.callCount(), 0)
  assert.deepEqual(events, [])
  assert.deepEqual(usage, [])
})

test('a failed build leaves the child unstarted without a usage attempt', async t => {
  const { run, decisions, events, usage, spawn } = setup(t, {
    title: 'Check', nodes: [task('edit'), task('preview', artifact)], edges: [{ source: 'edit', target: 'preview' }],
  })
  await run({
    loaded: () => false,
    inspect: async () => ({ target }),
    async build() { throw new Error('Compilation failed') },
  }, saved)
  assert.equal(decisions.at(-1)?.[0].state, 'failed')
  assert.equal(spawn.mock.callCount(), 0)
  assert.deepEqual(events, [])
  assert.deepEqual(usage, [])
})

test('Stop cancels a pending build without starting its child or interrupting completed independent work', async t => {
  const { run, controller, turns, events, usage } = setup(t, {
    title: 'Check',
    nodes: [task('edit'), task('preview', artifact), task('read', source)],
    edges: [{ source: 'edit', target: 'preview' }, { source: 'edit', target: 'read' }],
  })
  let started!: () => void
  const building = new Promise<void>(resolve => { started = resolve })
  const running = run({
    loaded: () => false,
    inspect: async () => ({ target }),
    async build(_target, signal) {
      started()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      signal.throwIfAborted()
    },
  }, saved)
  await building
  await drain()
  assert.equal(events.at(-1)?.status, 'completed')
  controller.abort()
  await running
  assert.deepEqual(turns, ['read'])
  assert.ok(usage.every(item => item.nodeId === 'read'))
})
