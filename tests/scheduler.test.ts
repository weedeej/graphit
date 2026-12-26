// node_modules/.bin/esbuild tests/scheduler.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import { progressAfterEdit, progressForRun, runOrder, runPath, startNodeId } from '../src/plan'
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
  currentNode: { id: string; title: string }
  graphPosition: { startId: string; parents: string[]; siblings: string[]; children: string[] }
  otherUserNodes: { id: string; parents: string[] | null }[]
  upstream: { id: string; title: string; direct: boolean; output: string }[]
  parallelTasks: { id: string; status: string }[]
  references?: { field: string; node: unknown }[]
}

type ToolReply = { success: boolean; contentItems: { text: string }[] }

// Hold each Codex turn open until the test returns its result. This exercises
// concurrent work and joins without wall-clock thresholds or a real CLI.
function harness(t: TestContext, canvas = graph) {
  const turns = new Map<string, Prompt & {
    finish: (status?: string) => void
    lookup: (nodeId: string) => Promise<ToolReply>
  }>()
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
    const turnId = 'turn'
    const tool = 'graphit_ancestor_output'
    let available = false
    const replies = new Map<string, ToolReply>()
    stdin.on('data', chunk => {
      const { id, method, params, result } = JSON.parse(chunk.toString())
      if (id === undefined) return
      if (!method) return replies.set(id, result)
      if (method === 'thread/start') {
        available = params.dynamicTools?.some(({ name }: { name: string }) => name === tool)
        return send({ id, result: { cwd: process.cwd(), thread: { id: threadId } } })
      }
      if (method !== 'turn/start') return send({ id, result: {} })
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      const prompt: Prompt = JSON.parse(params.input[0].text)
      const name = prompt.currentNode.title
      async function lookup(nodeId: string) {
        assert.ok(available)
        const callId = 'lookup-' + replies.size
        send({ id: callId, method: 'item/tool/call', params: {
          threadId, turnId, callId, tool, arguments: { nodeId },
        } })
        await drain()
        const reply = replies.get(callId)
        assert.ok(reply)
        return reply
      }
      turns.set(prompt.currentNode.id, { ...prompt, lookup, finish(status = 'completed') {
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
    runGraph(canvas, process.cwd(), event => events.push(event), controller.signal,
      async () => assert.fail('Unexpected Codex request'), { mode, progress, mentionContext: {
        projectId: 'project', live: () => ({}),
        canvases: [{ id: 'canvas', projectId: 'project', graph: canvas, activity: [], progress }],
      } })
  return { turns, events, run, controller }
}

test('a pending node preserves the preview but blocks run, resume and retry for the entire canvas', async t => {
  const proposal = structuredClone(graph)
  proposal.nodes.find(node => node.id === 'join')!.pending = true
  assert.deepEqual(runOrder(proposal).map(node => node.id), checkpoints.map(event => event.nodeId))
  const { run, events } = harness(t, proposal)
  for (const mode of ['run', 'resume', { retry: 'start' }] as const) {
    assert.throws(() => progressForRun(proposal, checkpoints, mode), /pending nodes/)
    await assert.rejects(run(mode, checkpoints), /pending nodes/)
  }
  assert.deepEqual(events, [])
})

test('the canvas distinguishes blocked dependencies from tasks outside the start path', () => {
  const reviewed = structuredClone(graph)
  reviewed.nodes.find(node => node.id === 'left')!.rejected = true
  const { order, blocked } = runPath(reviewed)
  assert.deepEqual(order.map(node => node.id), ['start', 'right'])
  assert.deepEqual(blocked, new Set(['left', 'deeper', 'join']))
  assert.deepEqual(runPath({ ...reviewed, startId: 'right' }).blocked, new Set())
})

test('a rejected branch blocks dependent joins and stays out of running task context', async t => {
  const reviewed = structuredClone(graph)
  const left = reviewed.nodes.find(node => node.id === 'left')!
  left.rejected = true
  assert.deepEqual(runOrder(reviewed).map(node => node.id), ['start', 'right'])
  assert.deepEqual(progressForRun(reviewed, checkpoints, 'resume').map(event => event.nodeId), ['start', 'right'])
  assert.throws(() => progressForRun(reviewed, checkpoints, { retry: 'left' }), /reachable/)
  const { run, turns } = harness(t, reviewed)
  const done = run()
  await drain()
  const start = turns.get('start')!
  assert.deepEqual(start.graphPosition.children, ['right'])
  assert.deepEqual(start.otherUserNodes.map(node => node.id), ['outside', 'right'])
  start.finish()
  await drain()
  turns.get('right')!.finish()
  await done
  assert.deepEqual([...turns.keys()], ['start', 'right'])

  const disconnected = { ...reviewed, edges: reviewed.edges.filter(edge => edge.target !== 'left') }
  assert.deepEqual(runOrder(disconnected).map(node => node.id), ['start', 'right', 'join'])
  delete left.rejected
  assert.deepEqual(runOrder(reviewed).map(node => node.id), checkpoints.map(event => event.nodeId))
})

test('a rejected Start Node does not silently promote another task', () => {
  const reviewed = structuredClone(graph)
  reviewed.nodes.find(node => node.id === 'start')!.rejected = true
  assert.equal(startNodeId(reviewed), 'start')
  assert.deepEqual(runOrder(reviewed), [])
  assert.throws(() => progressForRun(reviewed, checkpoints, 'run'), /Start Node/)
  assert.deepEqual(runOrder({ ...reviewed, startId: 'right' }).map(node => node.id), ['right', 'join'])
})

test('only reachable tasks run, split peers see each other and the join waits for both branches', async t => {
  const { turns, run } = harness(t)
  const done = run()
  await drain()
  assert.deepEqual([...turns.keys()], ['start'])
  assert.deepEqual(turns.get('start')!.upstream, [])
  assert.deepEqual(turns.get('start')!.graphPosition, {
    startId: 'start', parents: [], siblings: [], children: ['left', 'right'],
  })
  turns.get('start')!.finish()
  await drain()
  assert.deepEqual(new Set(turns.keys()), new Set(['start', 'left', 'right']))
  assert.deepEqual(turns.get('left')!.parallelTasks, [
    { id: 'right', status: 'running' },
  ])
  const right = turns.get('right')!
  assert.deepEqual(right.graphPosition, {
    startId: 'start', parents: ['start'], siblings: ['left'], children: ['join'],
  })
  const inputs = right.otherUserNodes.map(({ id, parents }) => [id, parents && parents.toSorted()])
  assert.deepEqual(Object.fromEntries(inputs), {
    outside: null, start: [], left: ['start'], deeper: ['left'], join: ['deeper', 'right'],
  })
  assert.deepEqual(right.parallelTasks, [
    { id: 'left', status: 'running' },
    { id: 'deeper', status: 'waiting' },
  ])
  turns.get('left')!.finish()
  await drain()
  assert.equal(turns.get('deeper')!.parallelTasks[0].id, 'right')
  turns.get('deeper')!.finish()
  await drain()
  assert.equal(turns.has('join'), false)
  right.finish()
  await drain()
  const { parents, siblings, children } = turns.get('join')!.graphPosition
  assert.deepEqual(parents.toSorted(), ['deeper', 'right'])
  assert.deepEqual(siblings, [])
  assert.deepEqual(children, [])
  assert.deepEqual(turns.get('join')!.upstream, [
    { id: 'right', title: 'right', direct: true, output: 'Result right' },
    { id: 'deeper', title: 'deeper', direct: true, output: 'Result deeper' },
  ])
  const ancestor = await turns.get('join')!.lookup('start')
  assert.equal(ancestor.success, true)
  assert.deepEqual(JSON.parse(ancestor.contentItems[0].text),
    { id: 'start', title: 'start', direct: false, output: 'Result start' })
  turns.get('join')!.finish()
  await done
  assert.equal(turns.has('outside'), false)
})

test('a retry preserves explicit mentions and limits lookup to completed ancestors', async t => {
  const canvas = structuredClone(graph)
  const deeper = canvas.nodes.find(node => node.id === 'deeper')!
  deeper.instruction = 'See @start'
  deeper.mentions = { instruction: [{ id: 'canvas', nodeId: 'start', start: 4, end: 10 }] }
  const { turns, run } = harness(t, canvas)
  const done = run({ retry: 'deeper' }, checkpoints)
  await drain()
  const turn = turns.get('deeper')!
  assert.deepEqual(turn.references?.map(({ field, node }) => ({ field, node })), [{
    field: 'instruction', node: {
      id: 'start', title: 'start', instruction: 'Do start', status: 'completed', output: 'Saved start',
    },
  }])
  const peer = await turn.lookup('right')
  assert.equal(peer.success, false)
  assert.doesNotMatch(peer.contentItems[0].text, /Saved right/)
  turn.finish()
  await done
})

test('a retry identifies same-titled siblings from either parent exactly once', async t => {
  const { turns, run } = harness(t, {
    ...graph,
    nodes: [...graph.nodes.map(n => n.id), 'copy', 'one', 'two'].map(id => ({
      id, title: 'Review', instruction: 'Review ' + id, x: 0, y: 0,
    })),
    edges: [
      ...graph.edges,
      { source: 'deeper', target: 'copy' }, { source: 'right', target: 'copy' },
      { source: 'deeper', target: 'one' }, { source: 'right', target: 'two' },
    ],
  })
  const done = run({ retry: 'join' }, checkpoints)
  await drain()
  const join = turns.get('join')!
  assert.equal(join.currentNode.title, 'Review')
  assert.deepEqual(join.graphPosition.siblings.toSorted(), ['copy', 'one', 'two'])
  assert.deepEqual(join.parallelTasks.map(task => task.id).sort(), ['copy', 'one', 'two'])
  join.finish()
  await done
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
  assert.deepEqual(turns.get('deeper')!.graphPosition, {
    startId: 'start', parents: ['left'], siblings: [], children: ['join'],
  })
  turns.get('deeper')!.finish()
  await drain()
  assert.deepEqual(turns.get('join')!.upstream.map(e => e.output),
    ['Saved right', 'Result deeper'])
  const join = turns.get('join')!
  for (const [id, output] of [['start', 'Saved start'], ['left', 'Result left']]) {
    const reply = await join.lookup(id)
    assert.equal(reply.success, true)
    assert.equal(JSON.parse(reply.contentItems[0].text).output, output)
  }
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

test('rematching preserves retry history while a manual return to the inherited model invalidates results', () => {
  const defaults = { model: 'basic' }
  const automatic = {
    ...graph, nodes: graph.nodes.map(node => node.id === 'left'
      ? { ...node, modelSettings: { model: 'advanced' }, inheritedModelSettings: defaults } : node),
  }
  const manual = {
    ...graph, nodes: graph.nodes.map(node => node.id === 'left' ? { ...node, modelSettings: defaults } : node),
  }
  const rematched = {
    ...graph, nodes: manual.nodes.map(node => node.id === 'left' ? { ...node, inheritedModelSettings: defaults } : node),
  }
  const prior = progressAfterEdit(automatic, rematched, checkpoints)
  assert.deepEqual(prior, checkpoints)
  assert.doesNotThrow(() => progressForRun(rematched, prior, { retry: 'left' }))
  const edited = progressAfterEdit(automatic, manual, checkpoints)
  assert.deepEqual(progressForRun(manual, edited, 'resume').map(event => event.nodeId), ['start', 'right'])
})
