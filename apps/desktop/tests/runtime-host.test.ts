// node_modules/.bin/esbuild tests/runtime-host.test.ts --bundle --platform=node --external:esbuild | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { BroadcastChannel } from 'node:worker_threads'
import { buildSync } from 'esbuild'
import { editGraph } from '../src/graph-edits'
import { LiveCanvases, type Steer } from '../src/live-canvases'
import { runGraph } from '../src/runner'
import { startRuntime } from '../src/runtime-host'
import type { Graph, Progress, UsageAttempt } from '../src/shared'
import { worktreeBoundary } from '../src/worktree-boundary'

// Only the worker sees the override. Node runs the disposable workspace's app-server.
function bundle(before = '') {
  return buildSync({
    stdin: { contents: before + '\nrequire("./src/node-runtime.ts")', resolveDir: process.cwd() },
    bundle: true, platform: 'node', format: 'cjs', write: false,
    define: { 'process.env.GRAPHIT_CODEX': 'process.execPath' },
  }).outputFiles[0].text
}
const code = bundle()

// Separate servers deliberately reuse every thread, turn and request ID.
function appServer() {
  const send = (packet: object) => console.log(JSON.stringify(packet))
  const scope = { threadId: 'thread', turnId: 'turn' }
  const event = (method: string, data: object) => send({ method, params: { ...scope, ...data } })
  const tool = (id: string, tool: string, args: object) =>
    send({ id, method: 'item/tool/call', params: { ...scope, tool, arguments: args } })
  const steering: string[] = []
  const output: Record<string, unknown> = { steering }
  function finish() {
    const text = JSON.stringify({ status: 'completed', output: JSON.stringify(output), additions: [] })
    event('item/completed', { item: { type: 'agentMessage', id: 'reply', phase: 'final_answer', text } })
    event('turn/completed', { turn: { id: scope.turnId, status: 'completed' } })
  }
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line: string) => {
    const { id, method, params, result, error } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') {
      const { model, modelProvider } = params
      output.thread = { model, modelProvider, baseUrl: params.config?.model_providers?.[modelProvider]?.base_url }
      output.tools = params.dynamicTools?.map((tool: { name: string }) => tool.name)
      return send({ id, result: {
        thread: { id: scope.threadId }, cwd: process.cwd(), model: model ?? 'base', modelProvider, reasoningEffort: 'low',
      } })
    }
    if (method === 'turn/start') {
      const text = params.input[0].text
      send({ id, result: { turn: { id: scope.turnId, status: 'inProgress' } } })
      if (text === 'provider error') {
        const error = { message: 'Provider refused the turn.' }
        return event('turn/completed', { turn: { id: scope.turnId, status: 'failed', error } })
      }
      if (text === 'rename node') {
        const scope = params.input.find((item: { text: string }) => item.text.includes('"liveCanvasIds"'))
        const ids = scope && JSON.parse(scope.text.split('\n').at(-1)).liveCanvasIds
        output.liveCanvasIds = ids
        return tool('rename', 'graphit_edit_node', { canvasId: ids?.[0] ?? 'release', nodeId: 'draft', title: 'Write' })
      }
      if (text === 'edit') {
        const changes = [{ path: '../private.txt' }]
        return send({ id: 'edit', method: 'item/fileChange/requestApproval', params: { ...scope, changes } })
      }
      if (text === 'move') {
        const fileChanges = { 'readme.txt': { move_path: '../private.txt' } }
        return send({ id: 'edit', method: 'applyPatchApproval', params: { ...scope, fileChanges } })
      }
      output.task = text
      const prompt = text.startsWith('{') ? JSON.parse(text) : undefined
      if (prompt?.tool) return tool('change', prompt.tool, prompt.args)
      const instruction = prompt ? prompt.currentNode?.instruction : text
      if (instruction === 'check settings') {
        const { model, effort, serviceTierForTurn, cyberAccessProgram } = params
        output.settings = { model, effort, serviceTierForTurn, cyberAccessProgram }
        event('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 9 } } })
        return finish()
      }
      if (text === 'retry' || text === 'check tools') return finish()
      event('item/completed', { item: { type: 'agentMessage', id: 'progress', phase: 'commentary', text } })
      return send({ id: 'ask', method: 'item/commandExecution/requestApproval', params: { ...scope, command: text } })
    }
    if (method === 'turn/steer') {
      steering.push(params.input[0].text)
      return send({ id, result: { turnId: scope.turnId } })
    }
    if (method) return send({ id, result: {} })
    if (error || id === 'edit') return finish()
    if (id === 'ask') {
      output.decision = result.decision
      return tool('progress', 'graphit_canvas_progress', { canvasId: output.task })
    }
    output[id] = result.success ? JSON.parse(result.contentItems[0].text) : result
    if (id === 'progress') return tool('refresh', 'graphit_build_decisions', {})
    if (id === 'refresh') return tool('peers', 'graphit_parallel_tasks', {})
    finish()
  })
}

const unscoped = async () => assert.fail('Unexpected unscoped decision')
async function setup(t: TestContext, worker = code) {
  const runtime = await startRuntime(worker, t.signal)
  t.after(() => runtime.close())
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'graphit-runtime-')))
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 10 }))
  await writeFile(join(cwd, 'app-server'), '(' + appServer.toString() + ')()')
  return { cwd, runtime }
}

test('Stop dismisses only its own decision and leaves a concurrent replacement turn steerable', async t => {
  const { cwd, runtime } = await setup(t)
  assert.ok(runtime.loaded('graphit_canvas_progress'))
  assert.ok(!runtime.loaded('unavailable'))

  async function start(task: string) {
    const controller = new AbortController()
    type Prompt = { method: string; command: unknown; signal: AbortSignal; answer: (decision: string) => void }
    let ask!: (prompt: Prompt) => void
    const pending = new Promise<Prompt>(resolve => { ask = resolve })
    const activity: string[] = []
    let model: string | undefined
    let steer: Steer | undefined
    let reason = 'Waiting'
    const result = runtime.runNode(cwd, task, controller.signal, unscoped, {
      onActivity: event => activity.push(event.text),
      settings: { provider: 'graphit_' + randomUUID() },
      live: {
        respond: (method, { command }, signal) => new Promise(resolve => {
          ask({ method, command, signal, answer: decision => resolve({ decision }) })
        }),
        onSteer(send) {
          steer = send
          return () => { steer = undefined }
        },
        call: async (tool, args) => ({ task, tool, args }),
        parallelTasks: () => [{ id: 'peer', commentary: reason }],
        buildDecisions: () => [{
          childId: task, need: { kind: 'source', producerIds: ['draft'], reason: 'Read source' },
          state: 'satisfied', reason,
        }],
      },
      resolveProvider: () => ({ name: 'Mock', baseUrl: 'https://mock.invalid', model: task }),
      onUsage: usage => { model = usage.model },
    })
    const prompt = await Promise.race([pending, result])
    assert.ok('command' in prompt)
    assert.equal(prompt.method, 'item/commandExecution/requestApproval')
    assert.equal(prompt.command, task)
    assert.deepEqual(activity, [task])
    assert.equal(model, task)
    reason = 'Ready for ' + task
    return { controller, result, ...prompt, get steer() { return steer } }
  }

  const first = await start('first')
  const second = await start('second')
  const steerFirst = first.steer
  assert.ok(steerFirst && second.steer)
  await steerFirst('Hold')
  first.controller.abort()
  await assert.rejects(first.result)
  assert.ok(first.signal.aborted)
  assert.equal(first.steer, undefined)
  await assert.rejects(steerFirst('Late message'))
  first.answer('decline')
  assert.ok(!second.signal.aborted)
  await second.steer('Continue')
  second.answer('accept')
  const output = JSON.parse((await second.result).output)
  assert.equal(output.task, 'second')
  assert.deepEqual(output.steering, ['Continue'])
  assert.equal(output.decision, 'accept')
  assert.deepEqual(output.progress, { task: 'second', tool: 'graphit_canvas_progress', args: { canvasId: 'second' } })
  assert.equal(output.refresh.buildDecisions[0].childId, 'second')
  assert.equal(output.refresh.buildDecisions[0].reason, 'Ready for second')
  assert.ok(output.tools.includes('graphit_parallel_tasks'))
  assert.deepEqual(output.peers.parallelTasks, [{ id: 'peer', commentary: 'Ready for second' }])
  assert.equal(second.steer, undefined)
})

test('a replacement runtime forwards the selected model and leaves unspecified reasoning to Codex', async t => {
  const { cwd, runtime } = await setup(t)
  for (const settings of [{}, { model: 'other' }, { model: 'other', effort: 'high' }]) {
    const result = await runtime.runNode(cwd, 'check settings', t.signal, unscoped, { settings })
    assert.deepEqual(JSON.parse(result.output).settings, settings)
  }
})

test('a worker uses inherited agent node settings for Codex and usage', async t => {
  const { cwd, runtime } = await setup(t)
  t.mock.method(childProcess, 'spawn', () => assert.fail('Expected the worker to start Codex'))
  const provider = 'graphit_' + randomUUID()
  const baseUrl = 'https://mock.invalid'
  const capability = 'graphit_canvas_progress'
  const target = { target: 'desktop', inputKey: 'current', packaged: false }
  const verified = { ...target, path: 'interim/desktop', capabilities: [capability] }
  const graph: Graph = {
    title: 'Review', modelSettings: { model: 'canvas', effort: 'low' },
    nodes: [
      { id: 'edit', title: 'Edit', instruction: 'Edit', x: 0, y: 0 },
      { id: 'check', title: 'Check', instruction: 'check settings', x: 0, y: 0, agentCreated: true,
        needs: [{ kind: 'runtime', target: capability, producerIds: ['edit'], reason: 'Read canvas progress.' }] },
    ],
    edges: [{ source: 'edit', target: 'check' }],
  }
  const events: Progress[] = []
  const usage: UsageAttempt[] = []
  await runGraph(graph, cwd, event => events.push(event), t.signal, unscoped, {
    mode: 'resume', progress: [{ nodeId: 'edit', status: 'completed', output: 'Edited' }],
    modelPreferences: {
      agentNode: { provider, model: 'selected', effort: 'ultra', serviceTier: 'priority', cyberAccessProgram: 'daybreakBlue' },
    },
    resolveProvider: () => ({ name: 'Mock', baseUrl, model: 'provider-default' }),
    onUsage: attempt => usage.push(attempt),
    buildBackend: {
      loaded: () => false,
      inspect: async () => ({ target, verified }),
      build: async () => assert.fail('The replacement is already verified'),
      restart: async () => runtime,
    },
  })
  const result = events.at(-1)
  assert.equal(result?.status, 'completed', result?.output)
  const { thread, settings } = JSON.parse(result.output!)
  assert.deepEqual(thread, { model: 'selected', modelProvider: provider, baseUrl })
  assert.deepEqual(settings, {
    model: 'selected', effort: 'ultra', serviceTierForTurn: 'priority', cyberAccessProgram: 'daybreakBlue',
  })
  assert.equal(usage[0]?.status, 'running')
  assert.equal(usage.at(-1)?.status, 'completed')
  assert.equal(usage.at(-1)?.inputTokens, 9)
  for (const attempt of usage) {
    assert.equal(attempt.model, 'selected')
    assert.equal(attempt.provider, provider)
  }
})

test('a replacement runtime forwards ordinary edits and blocks edits outside an experiment before approval', async t => {
  const { cwd, runtime } = await setup(t)
  const respond = t.mock.fn(async () => ({ decision: 'accept' }))
  for (const prompt of ['edit', 'move']) {
    await assert.rejects(runtime.runNode(cwd, prompt, t.signal, respond, {
      live: { verifyExperiment() {}, checkWrite: worktreeBoundary(cwd).check },
    }), /outside the experiment worktree/)
  }
  assert.equal(respond.mock.callCount(), 0)
  assert.equal((await runtime.runNode(cwd, 'edit', t.signal, respond)).status, 'completed')
  assert.equal(respond.mock.callCount(), 1)
  assert.ok(runtime.loaded('graphit_canvas_progress'))
})

test('failed or stopped startup and a closed runtime cannot serve a child', async t => {
  await assert.rejects(startRuntime('throw new Error("Startup failed")', t.signal))
  const stop = new AbortController()
  const pending = startRuntime(code, stop.signal)
  stop.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  const { cwd, runtime } = await setup(t)
  runtime.close()
  assert.ok(!runtime.loaded('graphit_canvas_progress'))
  await assert.rejects(runtime.runNode(cwd, 'closed', t.signal, unscoped))
})

test('a worker crash on first use withdraws its capabilities before the caller can retry', async t => {
  // Exit only the worker, after it reports ready and as it tries to open the first provider.
  const crash = 'require("node:child_process").spawn = () => process.exit(1)\n'
  const { cwd, runtime } = await setup(t, crash + code)
  assert.ok(runtime.loaded('graphit_canvas_progress'))
  await assert.rejects(runtime.runNode(cwd, 'first', t.signal, unscoped))
  assert.ok(!runtime.loaded('graphit_canvas_progress'))
  await assert.rejects(runtime.runNode(cwd, 'retry', t.signal, unscoped))
})

test('a provider failure leaves the same worker available for a retry', async t => {
  const { cwd, runtime } = await setup(t)
  await assert.rejects(runtime.runNode(cwd, 'provider error', t.signal, unscoped), /Provider refused the turn/)
  assert.ok(runtime.loaded('graphit_canvas_progress'))
  const result = await runtime.runNode(cwd, 'retry', t.signal, unscoped)
  assert.equal(JSON.parse(result.output).task, 'retry')
})

test('a replacement worker discovers node editing and respects each turn’s canvas access', async t => {
  const { cwd, runtime } = await setup(t)
  assert.ok(runtime.loaded('graphit_edit_node'))
  const node = { id: 'draft', title: 'Draft', instruction: 'Write the release notes.', x: 0, y: 0 }
  const graph = { title: 'Release', nodes: [node], edges: [] }
  const doc = { id: 'release', projectId: 'website', graph, progress: [], activity: [] }
  const live = new LiveCanvases(() => [doc], () => assert.fail(), () => assert.fail(),
    (_canvasId, _nodeId, patch) => Object.assign(node, patch))
  async function rename(referenced: boolean) {
    const mentions = referenced ? [{ id: doc.id, start: 0, end: 8 }] : []
    const call = live.forMentions(doc.projectId, mentions, { canvasId: 'editor', nodeId: 'plan' })
    const result = await runtime.runNode(cwd, 'rename node', t.signal, unscoped, {
      live: { call, liveCanvasIds: () => call?.canvasIds ?? [] },
    })
    const output = JSON.parse(result.output)
    assert.ok(output.tools.includes('graphit_edit_node'))
    assert.deepEqual(output.liveCanvasIds, referenced ? [doc.id] : undefined)
    return output.rename
  }
  assert.deepEqual(await rename(true), {
    canvasId: doc.id, nodeId: node.id, title: 'Write', instruction: node.instruction,
  })
  assert.equal(node.title, 'Write')
  assert.equal((await rename(false)).success, false)
})

test('a replacement worker discovers graph tools and moves and removes nodes only on mentioned canvases', async t => {
  const { cwd, runtime } = await setup(t)
  const tools = [
    'graphit_add_node', 'graphit_move_nodes', 'graphit_remove_nodes', 'graphit_connect_nodes', 'graphit_disconnect_nodes',
  ]
  for (const name of tools) assert.ok(runtime.loaded(name), name)
  const graph: Graph = {
    title: 'Release',
    nodes: ['plan', 'draft', 'review'].map(id => ({ id, title: id, instruction: '', x: 0, y: 0 })),
    edges: [{ source: 'plan', target: 'draft' }, { source: 'draft', target: 'review' }],
  }
  const doc = { id: 'release', projectId: 'website', graph, progress: [], activity: [] }
  const live = new LiveCanvases(() => [doc], () => assert.fail(), () => assert.fail(), undefined,
    (id, edit) => {
      assert.equal(id, doc.id)
      const { graph, nodeId } = editGraph(doc.graph, [], edit)
      doc.graph = graph
      return { nodeId }
    })
  async function change(tool: string, args: object, referenced: boolean) {
    const mentions = referenced ? [{ id: doc.id, start: 0, end: 8 }] : []
    const call = live.forMentions(doc.projectId, mentions, { canvasId: 'editor', nodeId: 'plan' })
    const prompt = JSON.stringify({ tool, args: { canvasId: doc.id, ...args } })
    const result = await runtime.runNode(cwd, prompt, t.signal, unscoped, {
      live: { call, liveCanvasIds: () => call?.canvasIds ?? [] },
    })
    const output = JSON.parse(result.output)
    for (const name of tools) assert.ok(output.tools.includes(name), name)
    return output.change
  }
  const positions = [{ nodeId: 'draft', x: -45.5, y: 90 }, { nodeId: 'review', x: 360, y: -32 }]
  const nodeIds = positions.map(({ nodeId }) => nodeId)
  assert.equal((await change('graphit_move_nodes', { positions }, false)).success, false)
  assert.deepEqual(doc.graph, graph)
  assert.deepEqual(await change('graphit_move_nodes', { positions }, true), { canvasId: doc.id })
  const moved = structuredClone(doc.graph)
  assert.deepEqual(moved.nodes.slice(1).map(({ id, x, y }) => ({ nodeId: id, x, y })), positions)
  assert.equal((await change('graphit_remove_nodes', { nodeIds }, false)).success, false)
  assert.deepEqual(doc.graph, moved)
  assert.deepEqual(await change('graphit_remove_nodes', { nodeIds }, true), { canvasId: doc.id })
  assert.deepEqual(doc.graph, { ...graph, nodes: [graph.nodes[0]], edges: [] })
})

test('a replacement cannot offer a canvas tool the running host cannot serve', async t => {
  const future = bundle(`
    import { canvasTools } from './src/live-canvases'
    import capabilities from './src/runtime-capabilities.json'
    canvasTools.push({ ...canvasTools[0], name: 'graphit_future_tool' })
    capabilities.push('graphit_future_tool')
  `)
  const { cwd, runtime } = await setup(t, future)
  assert.ok(runtime.loaded('graphit_canvas_progress'))
  assert.ok(!runtime.loaded('graphit_future_tool'))
  const result = await runtime.runNode(cwd, 'check tools', t.signal, unscoped, {
    live: { call: async () => ({}) },
  })
  const { tools } = JSON.parse(result.output)
  assert.ok(tools.includes('graphit_canvas_progress'))
  assert.ok(!tools.includes('graphit_future_tool'))
})

test('Stop ends a call even when a ready worker never handles its job', async t => {
  const received = new BroadcastChannel(randomUUID())
  t.after(() => received.close())
  const waiting = new Promise<void>(resolve => { received.onmessage = () => resolve() })
  const { cwd, runtime } = await setup(t, `
    const { parentPort, BroadcastChannel } = require('node:worker_threads')
    const received = new BroadcastChannel(${JSON.stringify(received.name)})
    parentPort.on('message', request => {
      if (request.type === 'capabilities') return parentPort.postMessage({ capabilities: ['graphit_canvas_progress'] })
      globalThis.unhandled = request
      received.postMessage('waiting')
    })
  `)
  const stop = new AbortController()
  const result = runtime.runNode(cwd, 'held', stop.signal, unscoped)
  await waiting
  stop.abort()
  await assert.rejects(result, { name: 'AbortError' })
})
