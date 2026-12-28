// node_modules/.bin/esbuild tests/worker-continuity.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import type { BuildBackend } from '../src/build-needs'
import { LibraryStore } from '../src/library'
import { runGraph } from '../src/runner'
import type { Graph, RunMode, Step } from '../src/shared'

const ready = 'graphit_app_restart_ready'
const manual = { instruction: 'Review the guide.', restartApp: true }
type LegacyTask = { instruction: string; restartApp?: boolean }

function node(id: string, intent: LegacyTask): Step {
  return { id, title: 'Review', x: 0, y: 0, ...intent }
}

type Turn = {
  currentNode: Pick<Step, 'id' | 'instruction'>
  step?: { focus: string }
  tools: string[]
  guidance: string
  handoff: (args: object) => Promise<boolean>
  finish: (status?: 'completed' | 'failed') => void
}

// Simulate Codex while retaining real usage, checkpoints and reopened profiles.
function harness(t: TestContext, task: LegacyTask | Graph, buildBackend?: BuildBackend) {
  const graph = 'nodes' in task ? task : { title: 'Review', nodes: [node('review', task)], edges: [] }
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-worker-continuity-')))
  const open = () => new LibraryStore(profile)
  const store = open()
  const { id } = store.newCanvas(store.openProject(profile).project.id)
  store.edit(id, graph)
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  const controller = new AbortController()
  t.after(() => {
    controller.abort()
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
    rmSync(profile, { recursive: true, force: true })
  })
  const turns: Turn[] = []
  let thread = 0
  t.mock.method(childProcess, 'spawn', () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
    const threadId = 'worker-' + ++thread
    const turnId = 'turn'
    let tools: string[] = []
    const replies = new Map<string, { success: boolean }>()
    stdin.on('data', chunk => {
      const { id, method, params, result } = JSON.parse(chunk.toString())
      if (id === undefined) return
      if (!method) return replies.set(id, result)
      if (method === 'thread/start') {
        tools = params.dynamicTools?.map(({ name }: { name: string }) => name) ?? []
        return send({ id, result: { thread: { id: threadId }, cwd: params.cwd } })
      }
      if (method !== 'turn/start') return send({ id, result: {} })
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      turns.push({
        ...JSON.parse(params.input[0].text), tools,
        guidance: params.input.slice(1).map(({ text }: { text: string }) => text).join('\n'),
        async handoff(args) {
          const callId = 'call-' + replies.size
          send({ id: callId, method: 'item/tool/call', params: {
            threadId, turnId, callId, tool: 'graphit_handoff', arguments: args,
          } })
          await drain()
          const reply = replies.get(callId)
          assert.ok(reply)
          return reply.success
        },
        finish(status = 'completed') {
          const text = JSON.stringify({ status, output: 'Reviewed.', additions: [] })
          send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text } } })
          send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
        },
      })
    })
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: () => stdout.end() })
  })
  function run(mode: RunMode = 'run', host = store) {
    const progress = host.begin(id, mode)
    const { dispatchId } = host.canvas(id).run!
    return runGraph(graph, profile, (event, attempt) => host.checkpoint(id, event, dispatchId, attempt),
      controller.signal, async () => assert.fail('Unexpected Codex request'), {
        mode, progress, atomicCheckpoints: true, onUsage: event => host.usage(id, event, dispatchId),
        buildBackend, onBuildDecisions: decisions => host.publishBuildDecisions(id, dispatchId, decisions),
      })
  }
  return { turns, run, store, id, open }
}

function checkWorker(turn: Turn) {
  assert.equal(turn.tools.includes(ready), false)
  assert.doesNotMatch(turn.guidance, /restart checkbox|Graphit desktop app restart|graphit_app_restart_ready/i)
}

test('a legacy checked task releases its child while a sibling is still running', async t => {
  const review = node('review', manual)
  const other = { instruction: 'Read the notes.' }
  const { turns, run, store, id } = harness(t, {
    title: 'Review', nodes: [node('start', other), review, node('sibling', other), node('next', other)],
    edges: [{ source: 'start', target: 'review' }, { source: 'start', target: 'sibling' },
      { source: 'review', target: 'next' }],
  })
  const job = run()
  await drain()
  turns[0].finish()
  await drain()
  const sibling = turns.find(w => w.currentNode.id === 'sibling')!
  const worker = turns.find(w => w.currentNode.id === 'review')!
  checkWorker(worker)
  checkWorker(sibling)
  worker.finish()
  await drain()
  assert.equal(store.canvas(id).progress.find(p => p.nodeId === 'review')?.status, 'completed')
  const next = turns.find(w => w.currentNode.id === 'next')!
  checkWorker(next)
  assert.equal(store.canvas(id).progress.find(p => p.nodeId === 'sibling')?.status, 'running')
  next.finish()
  sibling.finish()
  await job
  assert.equal(store.canvas(id).progress.find(p => p.nodeId === 'sibling')?.status, 'completed')
  assert.equal(store.canvas(id).progress.find(p => p.nodeId === 'next')?.status, 'completed')
})

test('a required worker can launch during a legacy checked sibling and run its own task', async t => {
  const check = node('check', { instruction: 'Check the preview.' })
  check.needs = [{ kind: 'runtime', producerIds: ['edit'], target: 'preview', reason: 'Exercise the preview.' }]
  const target = { target: 'preview', inputKey: 'updated', packaged: false }
  let finishLaunch!: () => void
  const launching = new Promise<void>(resolve => { finishLaunch = resolve })
  const { turns, run, store, id } = harness(t, {
    title: 'Preview', nodes: [node('edit', { instruction: 'Edit the guide.' }), node('review', manual), check],
    edges: [{ source: 'edit', target: 'review' }, { source: 'edit', target: 'check' }],
  }, {
    loaded: () => false,
    inspect: async () => ({ target, verified: { ...target, capabilities: ['preview'], path: 'interim/preview' } }),
    build: async () => assert.fail('The preview is already verified'),
    async restart(_build, _required, signal) {
      await launching
      signal.throwIfAborted()
      return {
        loaded: capability => capability === 'preview', close() {},
        runNode: async () => ({ status: 'completed', output: 'Verified preview', additions: [] }),
      }
    },
  })
  const job = run()
  await drain()
  turns[0].finish()
  await drain()
  const decision = () => store.canvas(id).run!.buildDecisions?.find(d => d.childId === 'check')
  assert.equal(decision()?.state, 'restarting')
  const review = turns.find(turn => turn.currentNode.id === 'review')!
  checkWorker(review)
  review.finish()
  await drain()
  assert.equal(store.canvas(id).progress.find(p => p.nodeId === 'review')?.status, 'completed')
  finishLaunch()
  await job
  assert.equal(decision()?.state, 'satisfied')
  assert.equal(store.canvas(id).progress.find(p => p.nodeId === 'check')?.output, 'Verified preview')
  assert.ok(store.canvas(id).usageAttempts?.some(a => a.nodeId === 'check' && a.status === 'completed'))
})

const steps = ['Review the guide.', 'Check the script.']
const handoff = { independent: true, summary: 'Review both files.', steps }

test('legacy task handoffs reach the last step and are preserved on re-open and Resume', async t => {
  const { turns, run, store, id, open } = harness(t, { instruction: steps.join(' '), restartApp: true })
  const job = run()
  await drain()
  const [source] = turns
  checkWorker(source)
  assert.equal(await source.handoff(handoff), true)
  source.finish()
  for (const focus of steps) {
    await drain()
    const worker = turns.at(-1)!
    assert.equal(worker.step?.focus, focus)
    checkWorker(worker)
    worker.finish()
  }
  await job
  const saved = store.canvas(id).progress[0]
  assert.equal(saved.status, 'completed')
  assert.deepEqual(saved.handoff?.steps.map(s => s.status), ['completed', 'completed'])
  const reopened = open()
  await run('resume', reopened)
  assert.deepEqual(reopened.canvas(id).progress[0], saved)
  assert.equal(turns.length, 3)
  const retry = run({ retry: 'review' }, reopened)
  await drain()
  const worker = turns.at(-1)!
  checkWorker(worker)
  worker.finish()
  await retry
  assert.equal(reopened.canvas(id).progress[0].status, 'completed')
})

test('a failed legacy handoff can retry its original assignment and complete all steps', async t => {
  const { turns, run, store, id } = harness(t, { instruction: steps.join(' '), restartApp: true })
  const initial = run()
  await drain()
  assert.equal(await turns[0].handoff(handoff), true)
  turns[0].finish()
  await drain()
  turns[1].finish('failed')
  await initial
  assert.equal(store.canvas(id).progress[0].status, 'failed')
  const job = run({ retry: 'review' })
  await drain()
  const source = turns[2]
  checkWorker(source)
  assert.equal(await source.handoff(handoff), true)
  source.finish()
  for (const focus of steps) {
    await drain()
    const step = turns.at(-1)!
    assert.equal(step.step?.focus, focus)
    checkWorker(step)
    step.finish()
  }
  await job
  assert.equal(store.canvas(id).progress[0].status, 'completed')
})
