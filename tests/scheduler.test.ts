// node_modules/.bin/esbuild tests/scheduler.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import { progressAfterEdit, progressForRun, runOrder } from '../src/plan'
import { runGraph } from '../src/runner'
import type { Graph, ModelSettings, Progress, RunMode } from '../src/shared'

// Both branches feed the join, but the left branch has an extra step.
const graph: Graph = {
  title: 'Split',
  startId: 'start',
  nodes: ['outside', 'start', 'left', 'right', 'deeper', 'join'].map(id => ({
    id, title: id, instruction: id === 'outside' ? '' : 'Do ' + id, x: 0, y: 0,
  })),
  edges: [
    ['outside', 'start'], ['outside', 'join'], ['start', 'left'], ['start', 'right'],
    ['left', 'deeper'], ['deeper', 'join'], ['right', 'join'],
  ].map(([source, target]) => ({ source, target })),
}
const checkpoints: Progress[] = ['start', 'left', 'right', 'deeper', 'join'].map(nodeId => ({
  nodeId, status: 'completed', output: 'Saved ' + nodeId,
}))

type Prompt = {
  currentNode: { title: string }
  upstream: { title: string; direct: boolean; output: string }[]
  parallelTasks: { title: string; instruction: string; status: string }[]
}

// Hold each Codex turn open until the test returns its result. This exercises
// concurrent work and joins without wall-clock thresholds or a real CLI.
function harness(t: TestContext) {
  const turns = new Map<string, Prompt & { finish: (status?: string) => void }>()
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  t.after(() => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })
  t.mock.method(childProcess, 'spawn', () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
    const threadId = 'test'
    stdin.on('data', chunk => {
      const { id, method, params } = JSON.parse(chunk.toString())
      if (id === undefined) return
      send({ id, result: method === 'thread/start' ? { cwd: process.cwd(), thread: { id: threadId } } : {} })
      if (method !== 'turn/start') return
      const prompt: Prompt = JSON.parse(params.input[0].text)
      const name = prompt.currentNode.title
      turns.set(name, { ...prompt, finish(status = 'completed') {
        const text = JSON.stringify({ status, output: 'Result ' + name, additions: [] })
        send({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text } } })
        send({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } })
      } })
    })
    return Object.assign(new EventEmitter(), {
      stdin, stdout, stderr: new PassThrough(), exitCode: null, kill: () => stdout.end(),
    })
  })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const events: Progress[] = []
  const run = (mode: RunMode = 'run', progress: Progress[] = []) =>
    runGraph(graph, process.cwd(), event => events.push(event), controller.signal,
      async () => assert.fail('Unexpected Codex request'), { mode, progress })
  return { turns, events, run, controller }
}

test('only reachable tasks run, split peers see each other and the join waits for both branches', async t => {
  const { turns, run } = harness(t)
  const done = run()
  await drain()
  assert.deepEqual([...turns.keys()], ['start'])
  assert.deepEqual(turns.get('start')!.upstream, [])
  turns.get('start')!.finish()
  await drain()
  assert.deepEqual(new Set(turns.keys()), new Set(['start', 'left', 'right']))
  assert.deepEqual(turns.get('left')!.parallelTasks, [
    { title: 'right', instruction: 'Do right', status: 'running' },
  ])
  assert.deepEqual(turns.get('right')!.parallelTasks, [
    { title: 'left', instruction: 'Do left', status: 'running' },
    { title: 'deeper', instruction: 'Do deeper', status: 'waiting' },
  ])
  turns.get('left')!.finish()
  await drain()
  assert.equal(turns.get('deeper')!.parallelTasks[0].title, 'right')
  turns.get('deeper')!.finish()
  await drain()
  assert.equal(turns.has('join'), false)
  turns.get('right')!.finish()
  await drain()
  assert.deepEqual(turns.get('join')!.upstream, [
    { title: 'start', direct: false, output: 'Result start' },
    { title: 'left', direct: false, output: 'Result left' },
    { title: 'right', direct: true, output: 'Result right' },
    { title: 'deeper', direct: true, output: 'Result deeper' },
  ])
  turns.get('join')!.finish()
  await done
  assert.equal(turns.has('outside'), false)
})

test('failure blocks new work and preserves a still-running sibling when it completes', async t => {
  const { run, turns, events } = harness(t)
  const done = run('resume', checkpoints.slice(0, 1))
  await drain()
  turns.get('right')!.finish('failed')
  await drain()
  turns.get('left')!.finish()
  await done
  assert.deepEqual(events.filter(e => e.status !== 'running').map(e => [e.nodeId, e.status]),
    [['right', 'failed'], ['left', 'completed']])
  assert.equal(turns.has('deeper'), false)
})

test('Stop interrupts every in-flight sibling and prevents descendants starting', async t => {
  const { run, turns, controller, events } = harness(t)
  const done = run('resume', checkpoints.slice(0, 1))
  await drain()
  controller.abort()
  await done
  assert.deepEqual(new Set(turns.keys()), new Set(['left', 'right']))
  assert.deepEqual(new Set(events.filter(e => e.status === 'stopped').map(e => e.nodeId)), new Set(['left', 'right']))
})

test('individual retry runs just the selected task and Resume uses only fresh or unaffected checkpoints', async t => {
  const { run, turns, events } = harness(t)
  const retry = { retry: 'left' }
  const kept = progressForRun(graph, checkpoints, retry)
  assert.deepEqual(kept.map(e => e.nodeId), ['start', 'right'])
  const done = run(retry, checkpoints)
  await drain()
  assert.deepEqual([...turns.keys()], ['left'])
  assert.equal(turns.get('left')!.upstream[0].output, 'Saved start')
  turns.get('left')!.finish()
  await done
  turns.clear()
  const resumed = run('resume', [...kept, events.at(-1)!, { nodeId: 'deeper', status: 'stopped' }])
  await drain()
  assert.deepEqual([...turns.keys()], ['deeper'])
  turns.get('deeper')!.finish()
  await drain()
  assert.deepEqual(turns.get('join')!.upstream.map(e => e.output),
    ['Saved start', 'Result left', 'Saved right', 'Result deeper'])
  turns.get('join')!.finish()
  await resumed
  assert.deepEqual([...turns.keys()], ['deeper', 'join'])
  assert.throws(() => progressForRun(graph, checkpoints, { retry: 'outside' }))
  assert.throws(() => progressForRun(graph, checkpoints.slice(1), retry))
})

test('changes invalidate affected dependencies without discarding unrelated work', () => {
  const kept = (next: Graph) => progressAfterEdit(graph, next, checkpoints).map(e => e.nodeId)
  const moved = { ...graph, title: 'New name', nodes: graph.nodes.map(n => ({ ...n, x: 10 })) }
  assert.deepEqual(kept(moved), checkpoints.map(e => e.nodeId))
  assert.deepEqual(kept({ ...graph, startId: 'left' }), [])
  assert.deepEqual(kept({ ...graph, nodes: graph.nodes.map(n => n.id === 'left' ? { ...n, instruction: 'Changed' } : n) }),
    ['start', 'right'])
  assert.deepEqual(kept({ ...graph, edges: [...graph.edges, { source: 'right', target: 'deeper' }] }),
    ['start', 'left', 'right'])
  assert.deepEqual(runOrder({ ...graph, startId: 'right' }).map(n => n.id), ['right', 'join'])
})

test('model settings edits invalidate only the changed node and its dependents on resume', () => {
  function configured(modelSettings: ModelSettings) {
    return { ...graph, nodes: graph.nodes.map(n => n.id === 'left' ? { ...n, modelSettings } : n) }
  }
  const overrides: ModelSettings[] = [
    { model: 'test-model' }, { effort: 'low' }, { serviceTier: 'priority' }, { cyberAccessProgram: 'daybreakRed' },
  ]
  for (const settings of overrides) {
    const edited = configured(settings)
    const current = progressAfterEdit(graph, edited, checkpoints)
    assert.deepEqual(progressForRun(edited, current, 'resume').map(event => event.nodeId), ['start', 'right'])
    assert.deepEqual(progressAfterEdit(edited, structuredClone(edited), checkpoints), checkpoints)
  }
  assert.deepEqual(progressAfterEdit(graph, configured({}), checkpoints), checkpoints)
})
