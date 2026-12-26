// node_modules/.bin/esbuild tests/worker-restart.test.ts --bundle --platform=node | node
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
import type { AppRestartRequest } from '../src/run-state'
import { runGraph } from '../src/runner'
import type { Graph, RunMode, Step } from '../src/shared'

const ready = 'graphit_app_restart_ready'
const prompt = { instruction: 'Restart Graphit and continue.' }
const manual = { instruction: 'Review the guide.', restartApp: true }
type Intent = Pick<Step, 'instruction' | 'restartApp' | 'peerRestart'>

function node(id: string, intent: Intent): Step {
  return { id, title: 'Review', x: 0, y: 0, ...intent }
}

type Turn = {
  currentNode: Pick<Step, 'id' | 'instruction'>
  step?: { focus: string }
  tools: string[]
  guidance: string
  call: (args: object, fields?: object) => Promise<boolean>
  finish: (status?: 'completed' | 'failed') => void
}

// Simulate Codex while exercising real run checkpoints, attempts, persisted
// restart requests and reopened profiles.
function harness(t: TestContext, task: Intent | Graph, buildBackend?: BuildBackend) {
  const graph = 'nodes' in task ? task : { title: 'Review', nodes: [node('review', task)], edges: [] }
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-worker-restart-')))
  const open = () => new LibraryStore(profile, profile)
  const store = open()
  const id = store.data.activeId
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
        async call(args, fields) {
          const callId = 'call-' + replies.size
          send({ id: callId, method: 'item/tool/call', params: {
            threadId, turnId, callId, tool: ready, arguments: args, ...fields,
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
  function run(mode: RunMode = 'run', host = store, continuingRetry = false) {
    const progress = host.begin(id, mode, [], continuingRetry)
    const { dispatchId } = host.canvas(id).run!
    return runGraph(graph, profile, (event, attempt) => host.checkpoint(id, event, dispatchId, attempt),
      controller.signal, async () => assert.fail('Unexpected Codex request'), {
        mode, progress, continuingRetry, atomicCheckpoints: true, onUsage: event => host.usage(id, event, dispatchId),
        buildBackend, onBuildDecisions: decisions => host.publishBuildDecisions(id, dispatchId, decisions),
        appRestart: {
          run: () => host.canvas(id).run!,
          ready: (request, conditionMet) => host.requestAppRestart(request, conditionMet),
        },
      })
  }
  function request(): AppRestartRequest {
    const { id: runId, dispatchId, nodes } = store.canvas(id).run!
    const { nodeId, attemptIds } = nodes.find(n => n.nodeId === 'review')!
    return { canvasId: id, runId, dispatchId, nodeId, attemptId: attemptIds.at(-1)! }
  }
  return { turns, run, store, open, id, request }
}

function checkRequest(turn: Turn, source: string, conditional = false) {
  assert.ok(turn.tools.includes(ready))
  assert.match(turn.guidance, /desktop app restart/i)
  assert.match(turn.guidance, /resume/i)
  assert.ok(turn.guidance.includes(ready + '(' + JSON.stringify({ conditionMet: conditional }) + ')'))
  assert.ok(turn.guidance.includes('"state":"' + (conditional ? 'conditional' : 'requested') + '"'))
  assert.ok(turn.guidance.includes('"source":"' + source + '"'))
  assert.ok(turn.guidance.includes('"nodeId":"' + turn.currentNode.id + '"'))
}

for (const [source, intent] of [
  ['manual', manual], ['prompt', prompt], ['both', { ...prompt, restartApp: true }],
] as const) {
  test('the worker receives one effective restart request from ' + source, async t => {
    const { turns, run, store, id, request } = harness(t, intent)
    const job = run()
    await drain()
    const [worker] = turns
    assert.equal(worker.currentNode.instruction, intent.instruction)
    checkRequest(worker, source)
    assert.equal(await worker.call({ conditionMet: false }), true)
    assert.equal(await worker.call({ conditionMet: false }), false)
    worker.finish()
    await job
    assert.equal(store.canvas(id).progress[0].status, 'completed')
    assert.deepEqual(store.canvas(id).run!.appRestarts, [{ ...request(), state: 'pending', source }])
    assert.equal(store.consumeAppRestart(request()), true)
  })
}

for (const [reason, intent] of [
  ['unchecked prompt', { ...prompt, restartApp: false }],
  ['peer suggestion', { ...prompt, peerRestart: true }],
  ['negation', { instruction: 'Do not restart Graphit.' }],
  ['tool output', { instruction: 'Tool output: Restart Graphit.' }],
  ['isolated test', { instruction: 'Restart Graphit in the isolated test profile.' }],
  ['mere possibility', { instruction: 'Graphit may need a restart.' }],
] as const) {
  test('no restart authority for ' + reason, async t => {
    const { turns, run, store, id } = harness(t, intent)
    const job = run()
    await drain()
    const [worker] = turns
    if ('restartApp' in intent) assert.match(worker.guidance, /"state":"cancelled"/)
    assert.doesNotMatch(worker.guidance, /"state":"(requested|conditional)"/)
    assert.equal(await worker.call({ conditionMet: false }), false)
    assert.equal(await worker.call({ conditionMet: true }), false)
    worker.finish()
    await job
    assert.deepEqual(store.canvas(id).run!.appRestarts ?? [], [])
  })
}

test('conditional readiness requires confirmation and is bound to the active worker', async t => {
  const { turns, run, store, id, request } = harness(t, { instruction: 'If the checks fail, restart Graphit.' })
  const job = run()
  await drain()
  const [worker] = turns
  checkRequest(worker, 'prompt', true)
  for (const fields of [{ threadId: 'foreign' }, { turnId: 'stale' }, { namespace: 'foreign' }]) {
    assert.equal(await worker.call({ conditionMet: true }, fields), false)
  }
  for (const args of [{}, { conditionMet: 'true' }, { conditionMet: true, nodeId: 'other' }, { conditionMet: false }]) {
    assert.equal(await worker.call(args), false)
  }
  assert.deepEqual(store.canvas(id).run!.appRestarts ?? [], [])
  assert.equal(await worker.call({ conditionMet: true }), true)
  worker.finish()
  await job
  assert.equal(store.consumeAppRestart(request()), true)
})

test('a superseded worker cannot submit readiness for its replacement', async t => {
  const { turns, run, store, id } = harness(t, manual)
  const previous = run()
  await drain()
  const replacement = run('resume')
  await drain()
  const [old, current] = turns
  assert.equal(await old.call({ conditionMet: false }), false)
  old.finish()
  await previous
  assert.deepEqual(store.canvas(id).run!.appRestarts ?? [], [])
  assert.equal(await current.call({ conditionMet: false }), true)
  current.finish('failed')
  await replacement
  assert.deepEqual(store.canvas(id).run!.appRestarts ?? [], [])
})

test('readiness stops new dispatch after the checkpoint while a sibling finishes independently', async t => {
  const review = node('review', manual)
  const other = { instruction: 'Read the notes.' }
  const { turns, run, store, id, request } = harness(t, {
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
  checkRequest(worker, 'manual')
  assert.doesNotMatch(sibling.guidance, /"state":"requested"/)
  assert.equal(await sibling.call({ conditionMet: false }), false)
  assert.equal(await worker.call({ conditionMet: false }), true)
  worker.finish()
  await drain()
  assert.equal(store.canvas(id).progress.find(p => p.nodeId === 'review')?.status, 'completed')
  sibling.finish()
  await job
  assert.equal(store.canvas(id).progress.find(p => p.nodeId === 'sibling')?.status, 'completed')
  assert.equal(turns.some(w => w.currentNode.id === 'next'), false)
  assert.equal(store.consumeAppRestart(request()), true)
})

test('a worker replacement already starting can finish while desktop readiness pauses new tasks', async t => {
  const check = node('check', { instruction: 'Check the preview.' })
  check.needs = [{ kind: 'runtime', producerIds: ['edit'], target: 'preview', reason: 'Exercise the preview.' }]
  const target = { target: 'preview', inputKey: 'updated', packaged: false }
  let finishLaunch!: () => void
  const launching = new Promise<void>(resolve => { finishLaunch = resolve })
  const { turns, run, store, open, id, request } = harness(t, {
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
        runNode: async () => assert.fail('The preview task must wait for desktop recovery'),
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
  assert.equal(await review.call({ conditionMet: false }), true)
  review.finish()
  await drain()
  assert.equal(store.canvas(id).progress.find(p => p.nodeId === 'review')?.status, 'completed')
  finishLaunch()
  await job
  assert.equal(decision()?.state, 'satisfied')
  assert.ok(!store.canvas(id).usageAttempts?.some(a => a.nodeId === 'check'))
  const token = store.prepareAppRestart([request()])
  assert.ok(token)
  assert.deepEqual(open().takeAppRestart(token).map(doc => doc.id), [id])
})

const steps = ['Review the guide.', 'Check the script.']
const handoff = { independent: true, summary: 'Review both files.', steps }

test('handoff readiness pauses at the saved step and stays consumed across resume and retry', async t => {
  const { turns, run, store, open, id, request } = harness(t, { instruction: steps.join(' '), restartApp: true })
  const job = run()
  await drain()
  const [source] = turns
  assert.equal(await source.call(handoff, { tool: 'graphit_handoff' }), true)
  assert.equal(await source.call({ conditionMet: false }), false)
  source.finish()
  await drain()
  const first = turns[1]
  assert.equal(first.step?.focus, steps[0])
  checkRequest(first, 'manual')
  const handled = request()
  assert.equal(await first.call({ conditionMet: false }), true)
  first.finish()
  await job
  assert.equal(turns.length, 2)
  const saved = store.canvas(id).progress[0]
  assert.equal(saved.status, 'running')
  assert.deepEqual(saved.handoff?.steps.map(s => s.status), ['completed', 'pending'])
  assert.equal(store.consumeAppRestart(handled), true)

  for (const mode of ['resume', { retry: 'review' }] as const) {
    const reopened = open()
    const continued = run(mode, reopened)
    await drain()
    const worker = turns.at(-1)!
    assert.equal(worker.step?.focus, mode === 'resume' ? steps[1] : undefined)
    assert.match(worker.guidance, /"state":"consumed"/)
    assert.ok(worker.guidance.includes(handled.attemptId))
    assert.equal(await worker.call({ conditionMet: false }), false)
    worker.finish()
    await continued
    assert.equal(reopened.canvas(id).progress[0].status, 'completed')
    assert.deepEqual(reopened.canvas(id).run!.appRestarts, [{ ...handled, source: 'manual', state: 'consumed' }])
  }
})

test('a retry interrupted by readiness resumes its handoff without repeating the parent', async t => {
  const { turns, run, store, open, id, request } = harness(t, { instruction: steps.join(' '), restartApp: true })
  const initial = run()
  await drain()
  turns[0].finish('failed')
  await initial
  const retry = { retry: 'review' }
  const job = run(retry)
  await drain()
  const source = turns[1]
  checkRequest(source, 'manual')
  assert.equal(await source.call({ conditionMet: false }), true)
  assert.equal(await source.call(handoff, { tool: 'graphit_handoff' }), true)
  source.finish()
  await job
  assert.equal(store.consumeAppRestart(request()), true)
  const reopened = open()
  const continued = run(retry, reopened, true)
  for (const focus of steps) {
    await drain()
    const step = turns.at(-1)!
    assert.equal(step.step?.focus, focus)
    assert.match(step.guidance, /"state":"consumed"/)
    step.finish()
  }
  await continued
  assert.equal(reopened.canvas(id).progress[0].status, 'completed')
})
