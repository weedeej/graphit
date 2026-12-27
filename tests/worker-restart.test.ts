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
  function run(mode: RunMode = 'run', host = store) {
    const progress = host.begin(id, mode)
    const { dispatchId } = host.canvas(id).run!
    return runGraph(graph, profile, (event, attempt) => host.checkpoint(id, event, dispatchId, attempt),
      controller.signal, async () => assert.fail('Unexpected Codex request'), {
        mode, progress, atomicCheckpoints: true, onUsage: event => host.usage(id, event, dispatchId),
        buildBackend, onBuildDecisions: decisions => host.publishBuildDecisions(id, dispatchId, decisions),
        appRestart: { run: () => host.canvas(id).run! },
      })
  }
  function request(): AppRestartRequest {
    const { id: runId, dispatchId, nodes } = store.canvas(id).run!
    const { nodeId, attemptIds } = nodes.find(n => n.nodeId === 'review')!
    return { canvasId: id, runId, dispatchId, nodeId, attemptId: attemptIds.at(-1)! }
  }
  function restart() {
    const build = { path: join(profile, 'Graphit.exe'), proof: 'verified' }
    const token = store.prepareAppRestart([request()], build)
    assert.ok(token)
    const replacement = open()
    replacement.takeAppRestart(token, build)
    assert.equal(replacement.canvas(id).run!.appRestarts?.[0].state, 'consumed')
    return replacement
  }
  return { turns, run, store, id, request, restart }
}

function checkRequest(turn: Turn) {
  assert.ok(turn.tools.includes(ready))
  assert.match(turn.guidance, /desktop app restart/i)
  assert.match(turn.guidance, /resume/i)
  assert.match(turn.guidance, /optional/i)
  assert.ok(turn.guidance.includes(ready + '({})'))
  assert.ok(turn.guidance.includes('"state":"requested"'))
  assert.ok(turn.guidance.includes('"source":"manual"'))
  assert.ok(turn.guidance.includes('"nodeId":"' + turn.currentNode.id + '"'))
}

for (const [reason, intent] of [
  ['ordinary instruction', manual], ['restart wording', { ...prompt, restartApp: true }],
  ['negative wording', { instruction: 'Do not restart Graphit.', restartApp: true }],
] as const) {
  test('a checked task needs no tool call for a restart with ' + reason, async t => {
    const { turns, run, store, id, request, restart } = harness(t, intent)
    const job = run()
    await drain()
    const [worker] = turns
    assert.equal(worker.currentNode.instruction, intent.instruction)
    checkRequest(worker)
    worker.finish()
    await job
    assert.equal(store.canvas(id).progress[0].status, 'completed')
    assert.deepEqual(store.canvas(id).run!.appRestarts, [{ ...request(), state: 'pending', source: 'manual' }])
    restart()
  })
}

for (const [reason, intent] of [
  ['prompt only', prompt],
  ['conditional instruction', { instruction: 'If needed, restart Graphit.' }],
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
    assert.equal(worker.tools.includes(ready), false)
    assert.equal(await worker.call({}), false)
    assert.doesNotMatch(worker.guidance, /"state":"(requested|conditional)"/)
    assert.equal(await worker.call({ conditionMet: false }), false)
    assert.equal(await worker.call({ conditionMet: true }), false)
    worker.finish()
    await job
    assert.deepEqual(store.canvas(id).run!.appRestarts ?? [], [])
  })
}

test('readiness is advisory and bound to the active checked worker', async t => {
  const { turns, run, store, id, request } = harness(t, manual)
  const job = run()
  await drain()
  const [worker] = turns
  checkRequest(worker)
  for (const fields of [{ threadId: 'foreign' }, { turnId: 'stale' }, { namespace: 'foreign' }]) {
    assert.equal(await worker.call({}, fields), false)
  }
  for (const args of [{ conditionMet: 'true' }, { nodeId: 'other' }, { conditionMet: true }, { conditionMet: false }]) {
    assert.equal(await worker.call(args), false)
  }
  assert.equal(await worker.call({}), true)
  assert.equal(await worker.call({}), false)
  assert.deepEqual(store.canvas(id).run!.appRestarts ?? [], [])
  worker.finish()
  await job
  assert.deepEqual(store.canvas(id).run!.appRestarts, [{ ...request(), state: 'pending', source: 'manual' }])
})

test('a superseded worker cannot submit readiness for its replacement', async t => {
  const { turns, run, store, id } = harness(t, manual)
  const previous = run()
  await drain()
  const replacement = run('resume')
  await drain()
  const [old, current] = turns
  assert.equal(await old.call({}), false)
  old.finish()
  await previous
  assert.deepEqual(store.canvas(id).run!.appRestarts ?? [], [])
  assert.equal(await current.call({}), true)
  current.finish('failed')
  await replacement
  assert.deepEqual(store.canvas(id).run!.appRestarts ?? [], [])
})

test('a checked success stops new dispatch after the checkpoint while a sibling finishes independently', async t => {
  const review = node('review', manual)
  const other = { instruction: 'Read the notes.' }
  const { turns, run, store, id, restart } = harness(t, {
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
  checkRequest(worker)
  assert.doesNotMatch(sibling.guidance, /"state":"requested"/)
  assert.equal(await sibling.call({}), false)
  assert.equal(await worker.call({}), true)
  worker.finish()
  await drain()
  assert.equal(store.canvas(id).progress.find(p => p.nodeId === 'review')?.status, 'completed')
  sibling.finish()
  await job
  assert.equal(store.canvas(id).progress.find(p => p.nodeId === 'sibling')?.status, 'completed')
  assert.equal(turns.some(w => w.currentNode.id === 'next'), false)
  restart()
})

test('a worker replacement already starting can finish while a desktop restart pauses new tasks', async t => {
  const check = node('check', { instruction: 'Check the preview.' })
  check.needs = [{ kind: 'runtime', producerIds: ['edit'], target: 'preview', reason: 'Exercise the preview.' }]
  const target = { target: 'preview', inputKey: 'updated', packaged: false }
  let finishLaunch!: () => void
  const launching = new Promise<void>(resolve => { finishLaunch = resolve })
  const { turns, run, store, id, restart } = harness(t, {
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
  assert.equal(await review.call({}), true)
  review.finish()
  await drain()
  assert.equal(store.canvas(id).progress.find(p => p.nodeId === 'review')?.status, 'completed')
  finishLaunch()
  await job
  assert.equal(decision()?.state, 'satisfied')
  assert.ok(!store.canvas(id).usageAttempts?.some(a => a.nodeId === 'check'))
  assert.equal(restart().canvas(id).run?.status, 'interrupted')
})

const steps = ['Review the guide.', 'Check the script.']
const handoff = { independent: true, summary: 'Review both files.', steps }

test('a checked task restarts only after the last handoff step and stays consumed across resume and retry', async t => {
  const { turns, run, store, id, request, restart } = harness(t, { instruction: steps.join(' '), restartApp: true })
  const job = run()
  await drain()
  const [source] = turns
  assert.equal(await source.call(handoff, { tool: 'graphit_handoff' }), true)
  assert.equal(await source.call({}), false)
  source.finish()
  await drain()
  const first = turns[1]
  assert.equal(first.step?.focus, steps[0])
  checkRequest(first)
  assert.equal(await first.call({}), true)
  first.finish()
  await drain()
  const last = turns[2]
  assert.equal(last.step?.focus, steps[1])
  assert.equal(await last.call({}), false)
  assert.deepEqual(store.canvas(id).run!.appRestarts ?? [], [])
  const handled = request()
  last.finish()
  await job
  const saved = store.canvas(id).progress[0]
  assert.equal(saved.status, 'completed')
  assert.deepEqual(saved.handoff?.steps.map(s => s.status), ['completed', 'completed'])
  assert.deepEqual(store.canvas(id).run!.appRestarts, [{ ...handled, source: 'manual', state: 'pending' }])
  const reopened = restart()
  await run('resume', reopened)
  assert.equal(turns.length, 3)
  const retry = run({ retry: 'review' }, reopened)
  await drain()
  const worker = turns.at(-1)!
  assert.match(worker.guidance, /"state":"consumed"/)
  assert.ok(worker.guidance.includes(handled.attemptId))
  assert.equal(await worker.call({}), false)
  worker.finish()
  await retry
  assert.equal(reopened.canvas(id).progress[0].status, 'completed')
  assert.deepEqual(reopened.canvas(id).run!.appRestarts, [{ ...handled, source: 'manual', state: 'consumed' }])
})

test('an unchecked handoff cannot authorize a desktop restart through any step', async t => {
  const actions = [steps[0], prompt.instruction]
  const { turns, run, store, id } = harness(t, { instruction: actions.join(' ') })
  const job = run()
  await drain()
  const [source] = turns
  assert.equal(await source.call({ ...handoff, steps: actions, summary: prompt.instruction }, { tool: 'graphit_handoff' }), true)
  source.finish()
  for (const action of actions) {
    await drain()
    const step = turns.at(-1)!
    assert.equal(step.step?.focus, action)
    assert.doesNotMatch(step.guidance, /"state":"requested"/)
    assert.equal(await step.call({}), false)
    step.finish()
  }
  await job
  assert.equal(store.canvas(id).progress[0].status, 'completed')
  assert.deepEqual(store.canvas(id).run!.appRestarts ?? [], [])
})

test('readiness cannot interrupt a checked retry or override a failed handoff', async t => {
  const { turns, run, store, id, restart } = harness(t, { instruction: steps.join(' '), restartApp: true })
  const initial = run()
  await drain()
  assert.equal(await turns[0].call({}), true)
  assert.equal(await turns[0].call(handoff, { tool: 'graphit_handoff' }), true)
  turns[0].finish()
  await drain()
  turns[1].finish('failed')
  await initial
  assert.deepEqual(store.canvas(id).run!.appRestarts ?? [], [])
  const job = run({ retry: 'review' })
  await drain()
  const source = turns[2]
  checkRequest(source)
  assert.equal(await source.call({}), true)
  assert.equal(await source.call(handoff, { tool: 'graphit_handoff' }), true)
  source.finish()
  for (const focus of steps) {
    await drain()
    const step = turns.at(-1)!
    assert.equal(step.step?.focus, focus)
    assert.match(step.guidance, /"state":"requested"/)
    assert.deepEqual(store.canvas(id).run!.appRestarts ?? [], [])
    step.finish()
  }
  await job
  assert.equal(restart().canvas(id).progress[0].status, 'completed')
})
