// node_modules/.bin/esbuild tests/runtime-handoff.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import type { BuildBackend, BuildDecision, NodeRuntime, VerifiedBuild } from '../src/build-needs'
import type { ChildNeed } from '../src/child-needs'
import { LibraryStore } from '../src/library'
import { runGraph } from '../src/runner'
import { buildDecisionsFor, type CanvasDoc, type Graph, type Step } from '../src/shared'

const target = { target: 'desktop', inputKey: 'current', packaged: false }
const verified: VerifiedBuild = { ...target, path: 'interim/desktop', capabilities: ['preview', 'navigation'] }
const preview = { kind: 'runtime', producerIds: ['edit'], target: 'preview', reason: 'Exercise preview.' } satisfies ChildNeed

function task(id: string, ...needs: ChildNeed[]): Step {
  return { id, title: id, instruction: 'Run ' + id, x: 0, y: 0, needs }
}

function graph(child = task('check', preview)): Graph {
  return { title: 'Preview', nodes: [task('edit'), child], edges: [{ source: 'edit', target: child.id }] }
}

// Hold individual turns open without starting Codex or touching a live desktop.
function originalRuntime(t: TestContext, cwd: string, held: string[]) {
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  t.after(() => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })
  const turns: string[] = []
  const pending = new Map<string, () => void>()
  t.mock.method(childProcess, 'spawn', () => {
    const stdin = new PassThrough(), stdout = new PassThrough()
    const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
    const threadId = 'thread'
    stdin.on('data', chunk => {
      const { id, method, params } = JSON.parse(chunk.toString())
      if (id === undefined) return
      if (method === 'thread/start') return send({ id, result: { cwd, thread: { id: threadId } } })
      send({ id, result: {} })
      if (method !== 'turn/start') return
      const node = JSON.parse(params.input[0].text).currentNode.id
      turns.push(node)
      function finish() {
        const text = JSON.stringify({ status: 'completed', output: 'Original ' + node, additions: [] })
        send({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text } } })
        send({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } })
      }
      if (held.includes(node)) pending.set(node, finish)
      else finish()
    })
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: () => stdout.end() })
  })
  return { turns, finish: (id: string) => pending.get(id)!() }
}

function setup(t: TestContext, plan = graph(), held: string[] = []) {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-runtime-handoff-')))
  const controller = new AbortController()
  t.after(() => {
    controller.abort()
    rmSync(folder, { recursive: true, force: true })
  })
  const original = originalRuntime(t, folder, held)
  const store = new LibraryStore(folder)
  const { id } = store.newCanvas(store.openProject(folder).project.id)
  store.edit(id, plan)
  const canvas = store.canvas(id)
  const saved = (): CanvasDoc => JSON.parse(readFileSync(join(folder, 'canvases', id, 'canvas.json'), 'utf8'))
  const reopen = () => new LibraryStore(folder).canvas(id)
  const turns: { nodeId: string; decisions: BuildDecision[]; focus?: string }[] = []
  const close = t.mock.fn()
  const runtime: NodeRuntime = {
    loaded: capability => verified.capabilities.includes(capability),
    async runNode(_cwd, input) {
      const { currentNode: { id: nodeId }, step } = JSON.parse(input)
      turns.push({ nodeId, decisions: buildDecisionsFor(saved(), nodeId), focus: step?.focus })
      return { status: 'completed', output: 'Replacement ' + nodeId, additions: [] }
    },
    close,
  }
  const backend: Required<BuildBackend> = {
    loaded: () => false,
    inspect: async () => ({ target, verified }),
    build: async () => assert.fail('The build is already verified'),
    restart: async () => runtime,
  }
  function run(mode: 'run' | 'resume' = 'run') {
    const progress = store.begin(id, mode)
    const { dispatchId } = canvas.run!
    return runGraph(plan, folder, (event, attempt) => store.checkpoint(id, event, dispatchId, attempt),
      controller.signal, async () => assert.fail('Unexpected provider request'), {
        mode, progress, buildBackend: backend, atomicCheckpoints: true,
        onUsage: attempt => store.usage(id, attempt, dispatchId),
        onBuildDecisions: decisions => store.publishBuildDecisions(id, dispatchId, decisions),
      }).finally(() => store.interrupt(id, dispatchId))
  }
  return { folder, controller, original, store, id, canvas, saved, reopen, turns, runtime, close, backend, run }
}

test('a join shares one verified runtime and preserves in-flight work in the same dispatch', async t => {
  const need = { ...preview, producerIds: ['edit', 'style'] }
  const plan: Graph = {
    title: 'Join',
    nodes: [task('start'), task('edit'), task('style'), task('read'),
      task('check', need, { ...need, target: 'navigation' }), task('inspect', need)],
    edges: [
      ...['edit', 'style', 'read'].map(target => ({ source: 'start', target })),
      ...need.producerIds.flatMap(source => ['check', 'inspect'].map(target => ({ source, target }))),
    ],
  }
  const { backend, runtime, run, saved, original, turns, canvas, reopen } = setup(t, plan, ['style', 'read'])
  let ready!: () => void
  const startup = new Promise<void>(resolve => { ready = resolve })
  const replacements: VerifiedBuild[] = []
  backend.restart = async build => {
    replacements.push(build)
    await startup
    return runtime
  }
  const running = run()
  const { id, dispatchId } = canvas.run!
  await drain()
  assert.equal(buildDecisionsFor(canvas, 'inspect')[0].state, 'anticipated')
  assert.deepEqual(replacements, [])
  original.finish('style')
  await drain()
  assert.deepEqual(replacements, [verified])
  const waiting = saved()
  assert.equal(waiting.run?.dispatchId, dispatchId)
  assert.deepEqual(waiting.progress.filter(p => p.status === 'completed').map(p => p.nodeId).sort(), ['edit', 'start', 'style'])
  assert.equal(waiting.progress.find(p => p.nodeId === 'read')?.status, 'running')
  for (const child of ['check', 'inspect']) {
    const decisions = buildDecisionsFor(waiting, child)
    assert.ok(decisions.length && decisions.every(d => d.state === 'restarting'))
    for (const decision of decisions) assert.deepEqual(decision.build, verified)
    assert.ok(!waiting.usageAttempts?.some(attempt => attempt.nodeId === child))
  }
  assert.equal(turns.length, 0)
  ready()
  await drain()
  assert.deepEqual(turns.map(p => p.nodeId).sort(), ['check', 'inspect'])
  for (const { decisions } of turns) assert.ok(decisions.length && decisions.every(d => d.state === 'satisfied'))
  original.finish('read')
  await running
  const final = reopen()
  assert.equal(final.run?.id, id)
  assert.equal(final.run?.dispatchId, dispatchId)
  assert.equal(final.run?.status, 'completed')
  assert.deepEqual(original.turns.sort(), ['edit', 'read', 'start', 'style'])
  assert.equal(final.progress.find(p => p.nodeId === 'read')?.output, 'Original read')
  assert.equal(final.progress.find(p => p.nodeId === 'check')?.output, 'Replacement check')
  assert.equal(final.usageAttempts?.length, plan.nodes.length)
  assert.deepEqual(replacements, [verified])
})

test('a live capability keeps work on the active runtime without starting a replacement', async t => {
  const { backend, original, run, turns, canvas } = setup(t)
  backend.loaded = capability => capability === preview.target
  const restart = t.mock.method(backend, 'restart')
  await run()
  assert.equal(restart.mock.callCount(), 0)
  assert.deepEqual(turns, [])
  assert.deepEqual(original.turns, ['edit', 'check'])
  assert.equal(canvas.run?.status, 'completed')
})

test('Stop cancels startup and discards a late replacement without admitting the child', async t => {
  const { backend, controller, runtime, close, run, store, id, saved, reopen, turns, original } = setup(t)
  let ready!: () => void
  let signal!: AbortSignal
  backend.restart = async (_build, _required, abort) => {
    signal = abort
    await new Promise<void>(resolve => { ready = resolve })
    return runtime
  }
  const running = run()
  await drain()
  const waiting = saved()
  assert.equal(buildDecisionsFor(waiting, 'check')[0].state, 'restarting')
  store.stop(id, waiting.run!.dispatchId)
  controller.abort()
  assert.ok(signal.aborted)
  ready()
  await running
  const final = reopen()
  assert.equal(final.run?.status, 'stopped')
  assert.deepEqual(final.progress, waiting.progress)
  assert.deepEqual(buildDecisionsFor(final, 'check'), [])
  assert.deepEqual(original.turns, ['edit'])
  assert.deepEqual(turns, [])
  assert.equal(close.mock.callCount(), 1)
})

test('siblings share a failed startup and retain the producer checkpoint for a later authorized resume', async t => {
  const plan = graph()
  plan.nodes.push(task('inspect', preview))
  plan.edges.push({ source: 'edit', target: 'inspect' })
  const { backend, run, reopen, original, turns } = setup(t, plan)
  const restart = t.mock.fn(async () => { throw new Error('private startup diagnostic') })
  backend.restart = restart
  await run()
  const failed = reopen()
  assert.equal(restart.mock.callCount(), 1)
  assert.equal(failed.run?.status, 'interrupted')
  for (const child of ['check', 'inspect']) {
    const [decision] = buildDecisionsFor(failed, child)
    assert.equal(decision.state, 'failed')
    assert.doesNotMatch(decision.reason, /private startup diagnostic/)
    assert.equal(failed.run?.nodes.find(n => n.nodeId === child)?.status, 'waiting')
  }
  assert.deepEqual(failed.progress.map(p => p.nodeId), ['edit'])
  assert.deepEqual(failed.usageAttempts?.map(a => a.nodeId), ['edit'])
  backend.loaded = capability => capability === preview.target
  await run('resume')
  const resumed = reopen()
  assert.equal(resumed.run?.status, 'completed')
  assert.equal(resumed.run?.id, failed.run?.id)
  assert.deepEqual(original.turns.sort(), ['check', 'edit', 'inspect'])
  assert.deepEqual(turns, [])
})

test('reopening during restart preserves checkpoints but cannot authorize execution from stale evidence', t => {
  const { folder, store, id, saved, original, turns } = setup(t)
  store.begin(id, 'run')
  const { dispatchId } = store.canvas(id).run!
  store.checkpoint(id, { nodeId: 'edit', status: 'completed', output: 'Saved edit' }, dispatchId)
  const starting: BuildDecision = {
    childId: 'check', need: preview, state: 'restarting', reason: 'Starting the replacement.', build: verified,
  }
  store.publishBuildDecisions(id, dispatchId, [starting])
  assert.deepEqual(buildDecisionsFor(saved(), 'check'), [starting])
  const restored = new LibraryStore(folder)
  const canvas = restored.canvas(id)
  assert.equal(canvas.run?.status, 'interrupted')
  assert.equal(canvas.run?.nodes.find(n => n.nodeId === 'check')?.status, 'waiting')
  const [decision] = buildDecisionsFor(canvas, 'check')
  assert.equal(decision.state, 'failed')
  assert.equal(decision.build, undefined)
  assert.deepEqual(canvas.progress.map(p => p.output), ['Saved edit'])
  restored.begin(id, 'resume')
  assert.notEqual(canvas.run?.dispatchId, dispatchId)
  restored.publishBuildDecisions(id, dispatchId, [{ childId: 'check', need: preview, state: 'satisfied', reason: 'Live.' }])
  restored.checkpoint(id, { nodeId: 'check', status: 'running' }, dispatchId)
  assert.deepEqual(buildDecisionsFor(canvas, 'check'), [])
  assert.deepEqual(canvas.progress.map(p => p.output), ['Saved edit'])
  assert.deepEqual(original.turns, [])
  assert.deepEqual(turns, [])
})

test('failed publication rolls back the handoff without interrupting a sibling or its checkpoint', async t => {
  const plan = graph()
  plan.nodes.push(task('read'))
  plan.edges.push({ source: 'edit', target: 'read' })
  const { store, original, run, turns, saved, reopen, close } = setup(t, plan, ['read'])
  const publish = store.publishBuildDecisions.bind(store)
  store.publishBuildDecisions = (id, dispatchId, decisions) => {
    if (decisions.some(d => d.state === 'satisfied')) throw new Error('Unable to persist the live capability.')
    return publish(id, dispatchId, decisions)
  }
  const running = run()
  await drain()
  const waiting = saved()
  assert.equal(buildDecisionsFor(waiting, 'check')[0].state, 'failed')
  assert.equal(waiting.progress.find(p => p.nodeId === 'read')?.status, 'running')
  original.finish('read')
  await running
  const final = reopen()
  assert.deepEqual(final.progress.map(p => [p.nodeId, p.status]), [['edit', 'completed'], ['read', 'completed']])
  assert.deepEqual(final.usageAttempts?.map(a => a.nodeId), ['edit', 'read'])
  assert.deepEqual(original.turns, ['edit', 'read'])
  assert.deepEqual(turns, [])
  assert.equal(close.mock.callCount(), 1)
})

test('a slow inspection cannot publish or start a build after a sibling need fails publication', async t => {
  const plan = graph(task('check', preview, { ...preview, target: 'navigation' }))
  const { store, backend, run, reopen, turns } = setup(t, plan)
  let release!: () => void
  backend.inspect = async need => {
    if (need.target === 'navigation') await new Promise<void>(resolve => { release = resolve })
    return { target }
  }
  const builds = t.mock.fn(async () => {})
  backend.build = builds
  const snapshots: BuildDecision[][] = []
  const publish = store.publishBuildDecisions.bind(store)
  let rejected = false
  store.publishBuildDecisions = (id, dispatchId, decisions) => {
    snapshots.push(decisions)
    if (!rejected && decisions.some(d => d.state === 'building')) {
      rejected = true
      throw new Error('Cannot publish build progress.')
    }
    return publish(id, dispatchId, decisions)
  }
  const running = run()
  await drain()
  assert.ok(rejected)
  release()
  await running
  await drain()
  assert.equal(builds.mock.callCount(), 0)
  assert.equal(snapshots.filter(snapshot => snapshot.some(d => d.state === 'building')).length, 1)
  assert.ok(snapshots.at(-1)?.every(d => d.state === 'failed'))
  const final = reopen()
  assert.equal(final.run?.nodes.find(n => n.nodeId === 'check')?.status, 'waiting')
  assert.deepEqual(final.usageAttempts?.map(a => a.nodeId), ['edit'])
  assert.deepEqual(turns, [])
})

test('the serving runtime must itself provide every capability even if the original has one', async t => {
  const navigation = { ...preview, target: 'navigation' }
  const { backend, runtime, close, run, reopen, original, turns } = setup(t, graph(task('check', preview, navigation)))
  backend.loaded = capability => capability === navigation.target
  runtime.loaded = capability => capability === preview.target
  await run()
  const final = reopen()
  assert.equal(final.run?.status, 'interrupted')
  assert.ok(buildDecisionsFor(final, 'check').some(d => d.state === 'failed'))
  assert.deepEqual(final.usageAttempts?.map(a => a.nodeId), ['edit'])
  assert.deepEqual(original.turns, ['edit'])
  assert.deepEqual(turns, [])
  assert.equal(close.mock.callCount(), 1)
})

test('a later sibling must verify extra capabilities on the shared worker before it can run', async t => {
  const plan = graph()
  plan.nodes.push(task('style'), task('inspect', preview, { ...preview, target: 'navigation' }))
  plan.edges.push({ source: 'edit', target: 'style' }, { source: 'edit', target: 'inspect' },
    { source: 'style', target: 'inspect' })
  const { backend, runtime, run, reopen, turns, original } = setup(t, plan, ['style'])
  backend.loaded = name => name === 'navigation'
  runtime.loaded = name => name === preview.target
  const restart = t.mock.method(backend, 'restart')
  const running = run()
  await drain()
  assert.deepEqual(turns.map(p => p.nodeId), ['check'])
  original.finish('style')
  await running
  const final = reopen()
  assert.equal(restart.mock.callCount(), 1)
  assert.equal(final.run?.nodes.find(n => n.nodeId === 'inspect')?.status, 'waiting')
  assert.ok(buildDecisionsFor(final, 'inspect').some(d => d.state === 'failed'))
  assert.equal(final.progress.find(p => p.nodeId === 'check')?.status, 'completed')
  assert.ok(!final.usageAttempts?.some(a => a.nodeId === 'inspect'))
  assert.deepEqual(turns.map(p => p.nodeId), ['check'])
})

test('a replacement verified against outdated inputs is discarded before dispatch', async t => {
  const { backend, runtime, close, run, reopen, original, turns } = setup(t)
  backend.restart = async () => {
    backend.inspect = async () => ({ target: { ...target, inputKey: 'changed' } })
    return runtime
  }
  await run()
  const final = reopen()
  assert.equal(buildDecisionsFor(final, 'check')[0].state, 'failed')
  assert.deepEqual(final.progress.map(p => p.nodeId), ['edit'])
  assert.deepEqual(original.turns, ['edit'])
  assert.deepEqual(turns, [])
  assert.equal(close.mock.callCount(), 1)
})

test('a replacement lost at dispatch cannot start or charge the dependent node', async t => {
  const { store, runtime, run, reopen, original, turns } = setup(t)
  const publish = store.publishBuildDecisions.bind(store)
  store.publishBuildDecisions = (id, dispatchId, decisions) => {
    const result = publish(id, dispatchId, decisions)
    if (decisions.some(d => d.state === 'satisfied')) runtime.loaded = () => false
    return result
  }
  await run()
  const final = reopen()
  assert.equal(buildDecisionsFor(final, 'check')[0].state, 'failed')
  assert.deepEqual(final.progress.map(p => p.nodeId), ['edit'])
  assert.deepEqual(final.usageAttempts?.map(a => a.nodeId), ['edit'])
  assert.deepEqual(original.turns, ['edit'])
  assert.deepEqual(turns, [])
})

test('a worker lost mid-turn leaves its node waiting, retains its last step and allows unrelated dispatch', async t => {
  const first = 'Inspect the preview.', next = 'Check the controls.'
  const plan = graph({ ...task('check', preview), instruction: first + '\n' + next })
  plan.nodes.push(task('read'), task('review'), task('publish'))
  plan.edges.push({ source: 'edit', target: 'read' }, { source: 'read', target: 'review' },
    { source: 'check', target: 'publish' })
  const { store, id, runtime, run, saved, original, reopen } = setup(t, plan, ['read'])
  store.begin(id, 'run')
  store.checkpoint(id, { nodeId: 'edit', status: 'completed', output: 'Saved edit' })
  store.checkpoint(id, { nodeId: 'check', status: 'running', handoff: {
    summary: 'Review the preview.', output: 'Prepared review',
    steps: [{ focus: first, status: 'completed', output: 'Saved inspection' }, { focus: next, status: 'pending' }],
  } })
  store.interrupt(id)
  let disconnect!: () => void
  runtime.runNode = async () => new Promise((_resolve, reject) => {
    disconnect = () => {
      runtime.loaded = () => false
      reject(new Error('Connection closed.'))
    }
  })
  const running = run('resume')
  await drain()
  assert.equal(saved().usageAttempts?.find(a => a.nodeId === 'check')?.status, 'running')
  disconnect()
  await drain()
  assert.equal(buildDecisionsFor(saved(), 'check')[0].state, 'failed')
  original.finish('read')
  await running
  const final = reopen()
  assert.equal(final.run?.status, 'interrupted')
  assert.equal(final.run?.nodes.find(n => n.nodeId === 'check')?.status, 'waiting')
  assert.equal(final.run?.nodes.find(n => n.nodeId === 'publish')?.status, 'waiting')
  assert.equal(final.progress.find(p => p.nodeId === 'edit')?.output, 'Saved edit')
  const checkpoint = final.progress.find(p => p.nodeId === 'check')
  assert.equal(checkpoint?.output, 'Prepared review\n\nSaved inspection')
  assert.deepEqual(checkpoint?.handoff?.steps.map(s => s.status), ['completed', 'stopped'])
  assert.deepEqual(final.usageAttempts?.filter(a => a.nodeId === 'check').map(a => [a.stepIndex, a.status]), [[1, 'stopped']])
  assert.deepEqual(original.turns, ['read', 'review'])
  assert.equal(final.progress.find(p => p.nodeId === 'review')?.status, 'completed')
})

test('a provider error on a healthy worker remains a failed task', async t => {
  const { runtime, run, reopen } = setup(t)
  runtime.runNode = async () => { throw new Error('Connection closed.') }
  await run()
  const final = reopen()
  assert.equal(final.run?.status, 'failed')
  assert.equal(buildDecisionsFor(final, 'check')[0].state, 'satisfied')
  assert.equal(final.run?.nodes.find(n => n.nodeId === 'check')?.status, 'failed')
  assert.equal(final.progress.find(p => p.nodeId === 'check')?.output, 'Connection closed.')
  assert.equal(final.usageAttempts?.find(a => a.nodeId === 'check')?.status, 'failed')
})

test('a provider error lets an independent runtime task finish and Resume reuses its result at the join', async t => {
  const plan = graph()
  plan.nodes.push(task('read'), task('review', { ...preview, producerIds: ['read'] }), task('report'), task('publish'))
  plan.edges.push({ source: 'edit', target: 'read' }, { source: 'read', target: 'review' },
    { source: 'check', target: 'report' }, { source: 'report', target: 'publish' }, { source: 'review', target: 'publish' })
  const { runtime, run, saved, original, reopen } = setup(t, plan, ['read'])
  const worker = runtime.runNode
  runtime.runNode = async () => { throw new Error('Provider unavailable.') }
  const running = run()
  await drain()
  assert.equal(saved().progress.find(p => p.nodeId === 'check')?.status, 'failed')
  runtime.runNode = worker
  original.finish('read')
  await running

  const failed = reopen()
  assert.equal(failed.run?.status, 'failed')
  assert.equal(failed.progress.find(p => p.nodeId === 'review')?.output, 'Replacement review')
  assert.equal(buildDecisionsFor(failed, 'review')[0].state, 'satisfied')
  assert.deepEqual(failed.run?.nodes.filter(n => n.status === 'waiting').map(n => n.nodeId), ['report', 'publish'])
  assert.ok(!failed.usageAttempts?.some(a => a.nodeId === 'report' || a.nodeId === 'publish'))

  await run('resume')
  const resumed = reopen()
  assert.equal(resumed.run?.status, 'completed')
  const independent = (doc: CanvasDoc) => doc.usageAttempts?.filter(a => a.nodeId === 'read' || a.nodeId === 'review')
  assert.deepEqual(independent(resumed), independent(failed))
  assert.equal(resumed.progress.find(p => p.nodeId === 'publish')?.status, 'completed')
})

test('loss between handoff steps preserves completed output and resume runs only the pending step', async t => {
  const first = 'Inspect the preview.', next = 'Check the controls.'
  const child = { ...task('check', preview), instruction: first + '\n' + next }
  const { store, id, runtime, backend, run, reopen, original, turns } = setup(t, graph(child))
  store.begin(id, 'run')
  store.checkpoint(id, { nodeId: 'edit', status: 'completed', output: 'Saved edit' })
  store.checkpoint(id, { nodeId: 'check', status: 'running', handoff: {
    summary: 'Review the preview.', output: 'Prepared review',
    steps: [{ focus: first, status: 'pending' }, { focus: next, status: 'pending' }],
  } })
  store.interrupt(id)
  const worker = runtime.runNode
  runtime.runNode = async (...args) => {
    const result = await worker(...args)
    runtime.loaded = () => false
    return result
  }
  await run('resume')
  const interrupted = reopen()
  const step = interrupted.progress.find(p => p.nodeId === 'check')
  assert.equal(step?.status, 'stopped')
  assert.deepEqual(step?.handoff?.steps.map(s => s.status), ['completed', 'pending'])
  assert.equal(step?.handoff?.steps[0].output, 'Replacement check')
  assert.deepEqual(interrupted.usageAttempts?.map(a => a.stepIndex), [0])
  backend.restart = async () => ({ loaded: () => true, runNode: worker, close: () => {} })
  await run('resume')
  const resumed = reopen()
  assert.equal(resumed.run?.status, 'completed')
  assert.equal(resumed.run?.id, interrupted.run?.id)
  assert.deepEqual(resumed.usageAttempts?.map(a => a.stepIndex), [0, 1])
  assert.deepEqual(turns.map(p => p.focus), [first, next])
  assert.deepEqual(original.turns, [])
})
