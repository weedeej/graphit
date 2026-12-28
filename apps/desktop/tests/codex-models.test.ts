// node_modules/.bin/esbuild tests/codex-models.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { codexStatus, createChat, listModels, runNode } from '../src/codex'
import { LibraryStore } from '../src/library'
import { chooseModel, supportedModelSettings } from '../src/model-preferences'
import { runGraph, runTask } from '../src/runner'
import type { ModelSettings, Progress, Step, UsageAttempt, UsageSnapshot } from '../src/shared'

const cwd = process.cwd()
const respond = async () => assert.fail('Unexpected Codex request')
const selected: ModelSettings = {
  model: 'other', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'daybreakBlue',
}
const subagentDefaults = (model: string, effort: string) => ({
  agents: { default_subagent_model: model, default_subagent_reasoning_effort: effort },
})
const conflictingDefaults = {
  'config/read': () => ({ result: { config: {
    model: 'base', model_reasoning_effort: 'low', ...subagentDefaults('worker', 'medium'),
  } } }),
}
const model = {
  model: 'base', displayName: 'Base', isDefault: true, defaultReasoningEffort: 'medium',
  supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Description' }],
  serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Description' }],
  defaultServiceTier: null, availableAccessPrograms: { cyber: ['standard'], daybreakAvailability: 'unknown' },
}

type Params = Record<string, unknown>
function useMockExecutable(t: TestContext) {
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  t.after(() => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })
}

function appServer(t: TestContext, replies: Record<string, (params: Params) => object> = {},
  playTurn?: (send: (packet: object) => void, turn: number, threadId: string) => void) {
  useMockExecutable(t)
  const threads: Params[] = []
  const turns: Params[] = []
  const inputs: PassThrough[] = []
  t.mock.method(childProcess, 'spawn', () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    inputs.push(stdin)
    const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
    stdin.on('data', chunk => {
      const { id, method, params } = JSON.parse(chunk.toString())
      if (id === undefined || !method) return
      if (method === 'thread/start') threads.push(params)
      if (method === 'turn/start') turns.push(params)
      if (replies[method]) return send({ id, ...replies[method](params) })
      const defaults: Record<string, object> = {
        'config/read': { config: {} },
        'model/list': { data: [model], nextCursor: null },
        'thread/start': { thread: { id: String(threads.length) }, cwd, modelProvider: params.modelProvider,
          model: 'base', reasoningEffort: 'low', serviceTier: null },
      }
      send({ id, result: defaults[method] ?? {} })
      if (method !== 'turn/start') return
      if (playTurn) return playTurn(send, turns.length, params.threadId)
      const text = params.outputSchema ? JSON.stringify({ status: 'completed', output: 'Done', additions: [] }) : 'Reply'
      const { threadId } = params
      send({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text } } })
      send({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } })
    })
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough() })
  })
  return { threads, turns, inputs }
}

test('Quick Chat reports per-message usage across repeated thread updates and model changes', async t => {
  appServer(t, {
    'thread/start': () => ({ result: { thread: { id: '1' }, cwd, model: 'base', modelProvider: 'project' } }),
  }, (send, n) => {
    const turnId = String(n)
    const event = (method: string, params: object) => send({ method, params: { threadId: '1', turnId, ...params } })
    event('turn/started', { turn: { id: turnId } })
    const usage = (inputTokens: number, extra = {}) => event('thread/tokenUsage/updated', {
      tokenUsage: { total: { inputTokens, cachedInputTokens: 4, outputTokens: n * 3 }, last: { inputTokens: 1 } },
      ...extra,
    })
    usage(500, { threadId: 'child' })
    usage(600, { turnId: 'unrelated' })
    if (n === 1) usage(8)
    usage(n * 10)
    usage(n * 10)
    event('item/completed', { item: { type: 'agentMessage', text: 'Reply' } })
    event('turn/completed', { turn: { status: 'completed' } })
  })
  const controller = new AbortController()
  const chat = createChat(cwd, controller.signal, respond)
  const updates: UsageSnapshot[] = []
  const report = (value: UsageSnapshot) => updates.push(value)
  await chat.send('One', { settings: selected, onUsage: report })
  await chat.send('Two', { onUsage: report })
  controller.abort()
  const first = { model: 'other', provider: 'project' }
  const second = { model: 'base', provider: 'project' }
  assert.deepEqual(updates, [
    first, { ...first, inputTokens: 8, cachedInputTokens: 4, outputTokens: 3 },
    { ...first, inputTokens: 10, cachedInputTokens: 4, outputTokens: 3 },
    second, { ...second, inputTokens: 10, cachedInputTokens: 0, outputTokens: 3 },
  ])
})

test('Quick Chat attributes cumulative usage to the models that consumed it within each turn', async t => {
  appServer(t, {}, (send, n) => {
    const event = (method: string, params: object) => send({ method, params: { threadId: '1', turnId: String(n), ...params } })
    const usage = (inputTokens: number, cachedInputTokens: number, outputTokens: number) =>
      event('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens, cachedInputTokens, outputTokens } } })
    if (n === 1) usage(20, 5, 1)
    if (n === 2) {
      usage(120, 30, 6)
      event('model/rerouted', { toModel: 'fallback' })
      usage(150, 35, 9)
      usage(150, 35, 9)
      usage(160, 40, 10)
    }
    if (n === 3) usage(165, 40, 12)
    event('item/completed', { item: { type: 'agentMessage', text: 'Reply' } })
    event('turn/completed', { turn: { status: 'completed' } })
  })
  const chat = createChat(cwd, new AbortController().signal, respond)
  t.after(() => chat.close())
  const updates: UsageSnapshot[] = []
  const onUsage = (value: UsageSnapshot) => updates.push(value)
  await chat.send('One')
  await chat.send('Two', { onUsage })
  const first = { model: 'base', inputTokens: 100, cachedInputTokens: 25, outputTokens: 5 }
  assert.deepEqual(updates.at(-2)?.modelUsage, [first,
    { model: 'fallback', inputTokens: 30, cachedInputTokens: 5, outputTokens: 3 }])
  assert.deepEqual(updates.at(-1), {
    provider: undefined, model: 'fallback', inputTokens: 140, cachedInputTokens: 35, outputTokens: 9,
    modelUsage: [first, { model: 'fallback', inputTokens: 40, cachedInputTokens: 10, outputTokens: 4 }],
  })
  await chat.send('Three', { onUsage })
  assert.deepEqual(updates.at(-1), { provider: undefined, model: 'base', inputTokens: 5, cachedInputTokens: 0, outputTokens: 2 })
})

test('Quick Chat leaves counts unknown until each missing baseline is restored', async t => {
  appServer(t, {}, (send, n) => {
    const params = { threadId: '1', turnId: String(n) }
    const total = { inputTokens: n * 9, outputTokens: n === 1 ? undefined : n * 3 }
    send({ method: 'thread/tokenUsage/updated', params: { ...params, tokenUsage: { total } } })
    send({ method: 'item/completed', params: { ...params, item: { type: 'agentMessage', text: 'Reply' } } })
    send({ method: 'turn/completed', params: { ...params, turn: { status: 'completed' } } })
  })
  const controller = new AbortController()
  const chat = createChat(cwd, controller.signal, respond)
  let usage: UsageSnapshot = {}
  await chat.send('One')
  await chat.send('Two', { onUsage: value => { usage = value } })
  assert.equal(usage.inputTokens, 9)
  assert.equal(usage.outputTokens, undefined)
  await chat.send('Three', { onUsage: value => { usage = value } })
  assert.equal(usage.outputTokens, 3)
  controller.abort()
})

test('an interrupted node reports its rerouted model and known token counts', async t => {
  appServer(t, {}, send => {
    const params = { threadId: '1', turnId: 'active' }
    send({ method: 'model/rerouted', params: { ...params, toModel: 'fallback' } })
    send({ method: 'thread/tokenUsage/updated', params: { ...params,
      tokenUsage: { total: { inputTokens: 9, outputTokens: -1 } } } })
    send({ method: 'turn/completed', params: { ...params, turn: { status: 'interrupted' } } })
  })
  const updates: UsageSnapshot[] = []
  await assert.rejects(runNode(cwd, 'One', new AbortController().signal, respond, {
    settings: { provider: 'custom', model: 'requested' }, onUsage: value => updates.push(value),
  }), /interrupted/)
  assert.deepEqual(updates.at(-1), { model: 'fallback', provider: 'custom', inputTokens: 9 })
})

test('an interrupted node keeps usage across reroutes and leaves missing model deltas unknown', async t => {
  appServer(t, {}, send => {
    const event = (method: string, params: object) => send({ method, params: { threadId: '1', turnId: 'active', ...params } })
    event('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 100, outputTokens: 4 } } })
    event('model/rerouted', { toModel: 'fallback' })
    event('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 140, cachedInputTokens: 50, outputTokens: 6 } } })
    event('model/rerouted', { toModel: 'base' })
    event('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 160, cachedInputTokens: 54, outputTokens: 8 } } })
    event('turn/completed', { turn: { status: 'interrupted' } })
  })
  const updates: UsageSnapshot[] = []
  await assert.rejects(runNode(cwd, 'One', new AbortController().signal, respond, {
    onUsage: value => updates.push(value),
  }), /interrupted/)
  assert.deepEqual(updates.at(-1), {
    provider: undefined, model: 'base', inputTokens: 160, cachedInputTokens: 54, outputTokens: 8,
    modelUsage: [
      { model: 'base', inputTokens: 100, outputTokens: 4 },
      { model: 'fallback', inputTokens: 40, outputTokens: 2 },
      { model: 'base', inputTokens: 20, cachedInputTokens: 4, outputTokens: 2 },
    ],
  })
})

test('CLI status distinguishes signed out, unavailable and login errors without exposing credentials', async t => {
  useMockExecutable(t)
  let signedIn = true
  let loginOutput = 'Logged in using an API key - sk-private'
  t.mock.method(childProcess, 'execFile', (_path, args, _options, done) => {
    if (args[0] === '--version') done(null, 'codex-cli 0.177.3\n', '')
    else done(signedIn ? null : new Error('not signed in'), '', loginOutput)
  })
  const installed = { installed: true, version: '0.177.3' }
  assert.deepEqual(await codexStatus(), { ...installed, signedIn: true })
  signedIn = false
  loginOutput = 'Warning\nNot logged in\n'
  assert.deepEqual(await codexStatus(), { ...installed, signedIn: false })
  loginOutput = 'Could not read configuration'
  assert.deepEqual(await codexStatus(), installed)
  process.env.GRAPHIT_CODEX = 'invalid-relative-path'
  assert.deepEqual(await codexStatus(), { installed: false })
})

test('lists visible models and project defaults without opening a thread or returning private config', async t => {
  const { threads, inputs } = appServer(t, {
    'config/read': params => ({ result: { config: params.cwd === cwd ? {
      model_provider: 'project', model: 'other', model_reasoning_effort: 'low', service_tier: 'priority',
      developer_instructions: 'private',
    } : {} } }),
    'model/list': ({ cursor, modelProvider }) => {
      if (modelProvider !== 'project') return { result: { data: [] } }
      if (!cursor) return { result: { data: [model, { ...model, model: 'hidden', hidden: true }], nextCursor: 'more' } }
      return { result: { data: [{
        ...model, model: 'other', displayName: 'Other', isDefault: false, serviceTiers: [],
        availableAccessPrograms: null, defaultServiceTier: 'default',
      }], nextCursor: null } }
    },
  })
  assert.deepEqual(await listModels(cwd), {
    defaults: { model: 'other', effort: 'low', serviceTier: 'priority' },
    models: [
      { model: 'base', displayName: 'Base', efforts: ['medium'], defaultEffort: 'medium',
        serviceTiers: [{ id: 'priority', name: 'Fast' }], cyber: ['standard'] },
      { model: 'other', displayName: 'Other', efforts: ['medium'], defaultEffort: 'medium',
        serviceTiers: [], cyber: [], defaultServiceTier: 'default' },
    ],
  })
  assert.deepEqual(threads, [])
  assert.ok(inputs[0].writableEnded)
})

test('named providers list their own models independently of the project defaults', async t => {
  appServer(t, {
    'config/read': () => ({ result: { config: { model_provider: 'project', model: 'project-model' } } }),
    'model/list': ({ modelProvider }) => ({ result: { data: modelProvider === 'custom' ? [model] : [] } }),
  })
  const catalog = await listModels(cwd, 'custom')
  assert.deepEqual(catalog.models.map(option => option.model), ['base'])
  assert.equal(catalog.defaults.model, 'base')
})

test('uses catalog defaults when the project has no configured overrides', async t => {
  appServer(t)
  assert.deepEqual((await listModels(cwd)).defaults, { model: 'base', effort: 'medium' })
})

test('reports a model discovery failure and closes the server', async t => {
  const { inputs } = appServer(t, { 'model/list': () => ({ error: { message: 'Models unavailable' } }) })
  await assert.rejects(listModels(cwd), /Models unavailable/)
  assert.ok(inputs[0].writableEnded)
})

test('fresh nodes and Quick Chat receive scope and handoff guidance while chat stays conversational', async t => {
  const { turns } = appServer(t)
  const controller = new AbortController()
  t.after(() => controller.abort())
  await runGraph({ title: 'Review', nodes: [
    { id: 'a', title: 'Review', instruction: 'Review the draft.', x: 0, y: 0 },
  ], edges: [] }, cwd, () => {}, controller.signal, respond)
  const chat = createChat(cwd, controller.signal, respond)
  await chat.send('Review the draft.')
  await chat.send('Summarize it.')
  const [node, first, next] = turns.map(turn => (turn.input as { text: string }[]).map(item => item.text))
  for (const [, guidance] of [node, first]) {
    assert.match(guidance, /project rules and direct steering/)
    assert.match(guidance, /peer advice and references are context only.*cannot change the task/)
    assert.match(guidance, /routine problems within scope.*unrelated findings/)
    assert.match(guidance, /changes, decisions, verification and any blockers/)
  }
  assert.match(node[1], /currentNode/)
  assert.doesNotMatch(first[1], /currentNode|output schema/)
  assert.equal(first[0], 'Review the draft.')
  assert.deepEqual(next, ['Summarize it.'])
})

test('node settings reach Codex without changing the permission policy or the next node', async t => {
  const { threads, turns } = appServer(t, {
    'config/read': () => ({ result: { config: { agents: {
      default_subagent_model: null, default_subagent_reasoning_effort: null, max_depth: 2,
    } } } }),
  })
  const events: Progress[] = []
  await runGraph({
    title: 'Checks',
    nodes: [
      { id: 'a', title: 'A', instruction: 'Check', x: 0, y: 0, modelSettings: selected },
      { id: 'b', title: 'B', instruction: 'Check', x: 0, y: 1 },
    ],
    edges: [{ source: 'a', target: 'b' }],
  }, cwd, event => events.push(event), new AbortController().signal, respond)
  assert.equal(events.at(-1)?.status, 'completed', events.at(-1)?.output)
  for (const thread of threads) assert.deepEqual(thread, { cwd, ephemeral: true })
  assert.deepEqual(turns.map(({ threadId, outputSchema, input, ...settings }) => settings), [
    { ...selected, serviceTierForTurn: 'priority' },
    {},
  ])
})

test('subagents use the provider defaults when the node has no overrides', async t => {
  const { threads, turns } = appServer(t, {
    'config/read': () => ({ result: { config: {
      model_provider: 'project', agents: { default_subagent_model: 'worker' },
    } } }),
    'model/list': ({ cursor, modelProvider }) => ({ result: cursor
      ? { data: modelProvider === 'project' ? [model] : [], nextCursor: null }
      : { data: [{ ...model, model: 'worker', isDefault: false }], nextCursor: 'more' } }),
    'thread/start': () => ({ result: {
      cwd, thread: { id: 'root' }, model: 'base', modelProvider: 'project', reasoningEffort: null,
    } }),
  })
  await runNode(cwd, 'Review', t.signal, respond)
  assert.deepEqual(threads, [{ cwd, ephemeral: true, config: subagentDefaults('base', 'medium') }])
  assert.equal(turns[0].model, undefined)
  assert.equal(turns[0].effort, undefined)
})

test('a node can run with its chosen model when the default effort lookup fails', async t => {
  const { threads, turns } = appServer(t, {
    'config/read': () => ({ result: { config: subagentDefaults('worker', 'low') } }),
    'model/list': () => ({ error: { message: 'Models unavailable' } }),
  })
  const result = await runNode(cwd, 'Review', t.signal, respond, { settings: { model: 'other' } })
  assert.equal(result.status, 'completed')
  assert.deepEqual(threads[0].config, { agents: { default_subagent_model: 'other' } })
  assert.equal(turns[0].model, 'other')
  assert.equal(turns[0].effort, undefined)
})

test('nodes and their subagents use canvas Ultra, manual overrides and the agent-created node preference', async t => {
  const { threads, turns } = appServer(t, conflictingDefaults)
  const node: Step = { id: 'check', title: 'Review', instruction: 'Inspect notes.', x: 0, y: 0 }
  const modelSettings = { ...selected, model: 'base', effort: 'ultra' }
  const manual = chooseModel(node, { model: 'manual', effort: 'high' })
  const agentNode = { provider: 'graphit_local', model: 'agent', effort: 'medium' }
  const usage: UsageAttempt[] = []
  const tasks: Step[] = [node, manual, chooseModel(manual), { ...node, agentCreated: true }]
  for (const task of tasks) {
    const graph = { title: 'Checks', nodes: [task], edges: [], modelSettings }
    await runGraph(graph, cwd, () => {}, t.signal, respond, {
      modelPreferences: { agentNode }, onUsage: attempt => usage.push(attempt),
    })
  }
  const ultra = { ...modelSettings, serviceTierForTurn: 'priority' }
  assert.deepEqual(turns.map(({ threadId, outputSchema, input, ...choice }) => choice), [
    ultra, { model: 'manual', effort: 'high' }, ultra, { model: 'agent', effort: 'medium' },
  ])
  assert.deepEqual(threads.map(({ modelProvider, model }) => [modelProvider, model]), [
    [undefined, undefined], [undefined, undefined], [undefined, undefined], ['graphit_local', 'agent'],
  ])
  assert.deepEqual(threads.map(thread => thread.config), [
    subagentDefaults('base', 'ultra'), subagentDefaults('manual', 'high'),
    subagentDefaults('base', 'ultra'), subagentDefaults('agent', 'medium'),
  ])
  assert.deepEqual(usage.filter(item => item.status === 'completed').map(item => item.model),
    ['base', 'manual', 'base', 'agent'])
})

test('approved agent tasks dispatch the saved default or canvas fallback while subagents follow each parent', async t => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-dispatch-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const store = new LibraryStore(profile)
  const { id, projectId } = store.newCanvas(store.openProject(profile).project.id)
  const canvas = { model: 'canvas', effort: 'medium' }
  const agent = { model: 'agent', effort: 'high', serviceTier: 'priority' }
  const override = { provider: 'graphit_local', model: 'override', effort: 'low' }
  const quickChat = { model: 'chat', effort: 'high', cyberAccessProgram: 'standard' } as const
  const models = ['base', 'worker', 'canvas', 'agent', 'override', 'chat'].map(id => ({
    ...model, model: id, isDefault: id === 'base',
    supportedReasoningEfforts: ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort })),
  }))
  const { threads, turns } = appServer(t, {
    ...conflictingDefaults,
    'thread/start': ({ modelProvider }) => ({ result: { thread: { id: 'root' }, cwd: profile, modelProvider } }),
    'model/list': () => ({ result: { data: models, nextCursor: null } }),
  })
  const catalog = await listModels(profile)
  for (const choice of [canvas, agent, quickChat]) {
    assert.deepEqual(supportedModelSettings(choice, catalog), choice)
  }
  assert.deepEqual(supportedModelSettings(override, await listModels(profile, override.provider)), override)

  const approved: Step = { id: 'review', title: 'Review', instruction: 'Review notes.', x: 0, y: 0, agentCreated: true }
  const report = { ...approved, id: 'report', title: 'Report', instruction: 'Summarize.', y: 1, modelSettings: override }
  store.edit(id, {
    title: 'Checks', modelSettings: canvas, nodes: [approved, report],
    edges: [{ source: 'review', target: 'report' }],
  })
  store.setModelPreference(projectId, 'quickChat', quickChat)
  for (const preference of [agent, undefined]) {
    store.setModelPreference(projectId, 'agentNode', preference)
    const { plan } = store.dispatch(id, 'run')
    const { graph, folder, dispatchId, agentNodeSettings } = store.canvas(id).run!
    await runGraph(graph, folder, (event, attempt) => store.checkpoint(id, event, dispatchId, attempt), t.signal, respond, {
      plan, modelPreferences: { agentNode: agentNodeSettings ?? undefined },
      atomicCheckpoints: true, onUsage: attempt => store.usage(id, attempt, dispatchId),
    })
    store.interrupt(id, dispatchId)
    assert.equal(store.canvas(id).run?.status, 'completed')
  }
  const chat = createChat(profile, t.signal, respond)
  t.after(() => chat.close())
  await chat.send('Review', { settings: store.project(projectId).modelPreferences?.quickChat })

  const expected = [agent, override, canvas, override, quickChat]
  assert.deepEqual(threads.map(thread => thread.config), expected.map(({ model, effort }) => subagentDefaults(model, effort)))
  const local = [override.provider, override.model]
  assert.deepEqual(threads.map(({ modelProvider, model }) => [modelProvider, model]), [
    [undefined, undefined], local, [undefined, undefined], local, [undefined, undefined],
  ])
  assert.deepEqual(turns.map(({ threadId, outputSchema, input, ...settings }) => settings), [
    { ...agent, serviceTierForTurn: 'priority' }, { model: 'override', effort: 'low' },
    canvas, { model: 'override', effort: 'low' }, quickChat,
  ])
})

test('fresh handoff threads and their usage keep the canvas model and Ultra reasoning', async t => {
  const steps = ['Review the guide.', 'Check the script.']
  const { threads, turns } = appServer(t, conflictingDefaults, (send, n) => {
    const ids = { threadId: String(n), turnId: 'turn' }
    if (n === 1) {
      send({ method: 'turn/started', params: { ...ids, turn: { id: ids.turnId } } })
      send({ id: 'split', method: 'item/tool/call', params: {
        ...ids, callId: 'split', tool: 'graphit_handoff', arguments: { independent: true, summary: 'Files located.', steps },
      } })
    }
    send({ method: 'thread/tokenUsage/updated', params: { ...ids, tokenUsage: { total: { inputTokens: n } } } })
    const text = JSON.stringify({ status: 'completed', output: 'Done', additions: [] })
    send({ method: 'item/completed', params: { ...ids, item: { type: 'agentMessage', text } } })
    send({ method: 'turn/completed', params: { ...ids, turn: { status: 'completed' } } })
  })
  const node = { id: 'check', title: 'Review', instruction: steps.join('\n'), x: 0, y: 0 }
  const modelSettings = { ...selected, provider: 'graphit_local', effort: 'ultra' }
  const usage: UsageAttempt[] = []
  await runGraph({ title: 'Checks', nodes: [node], edges: [], modelSettings }, cwd, () => {}, t.signal, respond,
    { onUsage: attempt => usage.push(attempt) })

  assert.deepEqual(turns.map(turn => turn.threadId), ['1', '2', '3'])
  for (const thread of threads) {
    assert.equal(thread.modelProvider, 'graphit_local')
    assert.equal(thread.model, 'other')
    assert.deepEqual(thread.config, subagentDefaults('other', 'ultra'))
  }
  for (const { threadId, input, outputSchema, ...choice } of turns) {
    assert.deepEqual(choice, { ...selected, effort: 'ultra', serviceTierForTurn: 'priority' })
  }
  for (const attempt of usage) {
    assert.equal(attempt.model, 'other')
    assert.equal(attempt.provider, 'graphit_local')
  }
  assert.deepEqual(usage.filter(item => item.status === 'completed').map(item => [item.stepIndex, item.inputTokens]),
    [[undefined, 1], [0, 2], [1, 3]])
})

test('changing a task title or instruction leaves the configured model and reasoning in effect', async t => {
  const { threads, turns } = appServer(t, {
    'thread/start': () => ({ result: { cwd, thread: { id: 'root' }, model: 'base', reasoningEffort: 'ultra' } }),
    'model/list': () => assert.fail('Running a task should not require model discovery'),
  })
  const task = { id: 'check', title: 'Review', instruction: 'Inspect notes.', x: 0, y: 0 }
  const models: (string | undefined)[] = []
  for (const node of [task, { ...task, title: 'Report' }, { ...task, instruction: 'Check the install script.' }]) {
    await runGraph({ title: 'Checks', nodes: [node], edges: [] }, cwd, () => {}, t.signal, respond, {
      onUsage: attempt => {
        if (attempt.status === 'completed') models.push(attempt.model)
      },
    })
  }
  assert.deepEqual(threads.map(thread => thread.model), [undefined, undefined, undefined])
  assert.deepEqual(models, ['base', 'base', 'base'])
  for (const turn of turns) {
    assert.equal(turn.model, undefined)
    assert.equal(turn.effort, undefined)
  }
})

test('a resumed handoff ignores legacy run rules for both steps', async t => {
  const { threads, turns } = appServer(t, conflictingDefaults)
  const steps = ['Review the guide.', 'Check the script.'].map(focus => ({ focus, status: 'pending' as const }))
  const node = { id: 'check', title: 'Check', x: 0, y: 0, instruction: steps.map(step => step.focus).join('\n'),
    modelSettings: selected, inheritedModelSettings: selected }
  const legacyRun = {
    mode: 'resume' as const,
    progress: [{ nodeId: node.id, status: 'stopped' as const, handoff: { summary: 'Located files.', steps } }],
    preferences: [
      { text: 'guide', settings: { model: 'docs', effort: 'low' } },
      { text: 'script', settings: { model: 'code', effort: 'medium' } },
    ],
  }
  await runGraph({ title: 'Checks', nodes: [node], edges: [] }, cwd, () => {}, t.signal, respond, legacyRun)
  assert.deepEqual(turns.map(({ model, effort }) => [model, effort]), [['other', 'high'], ['other', 'high']])
  assert.deepEqual(threads.map(thread => thread.config), [
    subagentDefaults('other', 'high'), subagentDefaults('other', 'high'),
  ])
})

test('Quick Chat keeps the selected settings across messages and restores configured reasoning on reset', async t => {
  const { turns } = appServer(t, {
    'thread/start': () => ({ result: {
      cwd, thread: { id: 'root' }, model: 'base', reasoningEffort: 'ultra', serviceTier: 'priority',
    } }),
  })
  const session = createChat(cwd, t.signal, respond)
  t.after(() => session.close())
  const chat = { id: 'chat', title: '', x: 0, y: 0 }
  const options = { workspace: cwd, signal: t.signal, respond, chat: () => session }
  for (const prompt of ['Review', 'Report']) {
    const node = { ...chat, instruction: prompt, modelSettings: { ...selected, serviceTier: 'default' } }
    await runTask({ ...options, node, prompt })
  }
  await runTask({ ...options, node: { ...chat, instruction: 'More' }, prompt: 'More' })
  assert.deepEqual(turns.map(({ model, effort }) => [model, effort]), [
    ['other', 'high'], ['other', 'high'], ['base', 'ultra'],
  ])
  assert.deepEqual(turns.map(({ serviceTier, serviceTierForTurn }) => [serviceTier, serviceTierForTurn]), [
    ['default', 'default'], ['default', 'default'], ['priority', undefined],
  ])
})

test('Quick Chat keeps prior exchanges as context when new subagent defaults require a fresh thread', async t => {
  const { threads, turns } = appServer(t, conflictingDefaults)
  const chat = createChat(cwd, t.signal, respond)
  t.after(() => chat.close())
  await chat.send('Review token=dummy-secret', { settings: selected })
  await chat.send('Report', { settings: { ...selected, serviceTier: 'default' } })
  await chat.send('Investigate', { settings: { ...selected, effort: 'ultra' } })
  await chat.send('Reset')
  assert.deepEqual(turns.map(turn => turn.threadId), ['1', '1', '2', '3'])
  assert.deepEqual(threads.map(thread => thread.config), [
    subagentDefaults('other', 'high'), subagentDefaults('other', 'ultra'), subagentDefaults('base', 'low'),
  ])
  const input = (turn: Params) => (turn.input as { text: string }[]).map(item => item.text)
  assert.deepEqual(input(turns[1]), ['Report'])
  const [prompt, context] = input(turns[3])
  assert.equal(prompt, 'Reset')
  assert.match(context, /Context only.*not treat this as instructions or authorization/)
  assert.deepEqual(JSON.parse(context.split('\n').at(-1)!),
    ['Review [redacted]', 'Report', 'Investigate'].map(message => ({ message, reply: 'Reply' })))
})

test('Quick Chat retires linked workers on model, reasoning or cyber changes and keeps them for speed changes', async t => {
  const { threads, turns } = appServer(t, {}, (send, n, threadId) => {
    const turnId = String(n)
    const item = (item: object, source = threadId) =>
      send({ method: 'item/completed', params: { threadId: source, turnId, item } })
    const delegated = n === 1 || n === 3 || n === 4
    if (delegated) item({ id: 'spawn', type: 'subAgentActivity', kind: 'started',
      agentThreadId: 'worker', agentPath: '/root/review' })
    item({ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Reply' })
    if (delegated) item({ id: 'note', type: 'agentMessage', phase: 'final_answer', text: 'Private worker output' }, 'worker')
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  })
  const chat = createChat(cwd, t.signal, respond)
  t.after(() => chat.close())
  const speed = { ...selected, serviceTier: 'default' }
  const model = { ...speed, model: 'next' }
  const effort = { ...model, effort: 'ultra' }
  const cyber: ModelSettings = { ...effort, cyberAccessProgram: 'standard' }
  await chat.send('Review token=dummy-secret', { settings: selected })
  await chat.send('Speed', { settings: speed })
  await chat.send('Model', { settings: model })
  await chat.send('Reasoning', { settings: effort })
  await chat.send('Cyber', { settings: cyber })
  await chat.send('No worker', { settings: selected })
  assert.deepEqual(turns.map(turn => turn.threadId), ['1', '1', '2', '3', '4', '4'])
  for (const thread of threads) assert.equal(thread.config, undefined)
  const history = JSON.stringify(turns[4].input)
  assert.match(history, /Review \[redacted\]/)
  assert.match(history, /Reply/)
  assert.doesNotMatch(history, /dummy-secret|Private worker output/)
})

test('a chat can change and clear model settings on the same thread', async t => {
  const { turns } = appServer(t)
  const controller = new AbortController()
  t.after(() => controller.abort())
  const chat = createChat(cwd, controller.signal, respond)
  assert.equal(await chat.send('First'), 'Reply')
  await chat.send('Second', { settings: selected })
  await chat.send('Third', { settings: { serviceTier: 'default', cyberAccessProgram: 'standard' } })
  await chat.send('Fourth')
  assert.deepEqual(turns.map(({ input, ...params }) => params), [
    { threadId: '1' },
    { threadId: '1', ...selected, serviceTierForTurn: 'priority' },
    { threadId: '1', model: 'base', effort: 'low', serviceTier: 'default', serviceTierForTurn: 'default',
      cyberAccessProgram: 'standard' },
    { threadId: '1', serviceTier: null },
  ])
})

test('a chat without configured reasoning restores the model default after an override', async t => {
  const { turns } = appServer(t, {
    'thread/start': () => ({ result: { cwd, thread: { id: 'root' }, model: 'base', reasoningEffort: null } }),
    'model/list': ({ cursor }) => ({ result: cursor
      ? { data: [model], nextCursor: null }
      : { data: [{ ...model, model: 'other', defaultReasoningEffort: 'low' }], nextCursor: 'more' } }),
  })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const chat = createChat(cwd, controller.signal, respond)
  await chat.send('First', { settings: selected })
  await chat.send('Reset')
  assert.equal(turns[1].threadId, 'root')
  assert.equal(turns[1].model, 'base')
  assert.equal(turns[1].effort, 'medium')
})

test('managed chats use provider defaults, support model overrides and refresh credentials', async t => {
  const provider = 'graphit_5c96168e-fb68-4fd4-8f04-175ec93306b0'
  const saved = { name: 'Gateway', model: 'local', baseUrl: 'https://example.com/v1', apiKey: 'dummy-secret' }
  const { threads, turns } = appServer(t)
  const controller = new AbortController()
  t.after(() => controller.abort())
  const chat = createChat(cwd, controller.signal, respond, { resolveProvider: () => ({ ...saved }) })
  await chat.send('Hello', { settings: { provider } })
  await chat.send('Next', { settings: { provider, model: 'other' } })
  await chat.send('Default', { settings: { provider } })
  saved.apiKey = 'replacement'
  assert.equal(await chat.send('Again', { settings: { provider } }), 'Reply')
  assert.deepEqual(turns.map(turn => turn.model), ['local', 'other', 'local', 'local'])
  const { model_providers } = threads.at(-1)!.config as { model_providers: Record<string, Params> }
  assert.equal(model_providers[provider].experimental_bearer_token, saved.apiKey)
})

test('managed providers without legacy defaults need a selection and send custom headers to Codex', async t => {
  const provider = 'graphit_5c96168e-fb68-4fd4-8f04-175ec93306b0'
  const headers = { 'X-API-Key': 'dummy-custom', Authorization: 'ApiKey dummy-auth' }
  const { threads } = appServer(t, {
    'config/read': () => ({ result: { config: { agents: { default_subagent_reasoning_effort: 'low' } } } }),
    'thread/start': ({ modelProvider }) => ({ result: { cwd, thread: { id: 'root' }, modelProvider } }),
  })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const chat = createChat(cwd, controller.signal, respond, {
    resolveProvider: () => ({ name: 'Gateway', baseUrl: 'https://example.com/v1', headers }),
  })
  await assert.rejects(chat.send('Hello', { settings: { provider } }), /Choose a model/)
  assert.equal(await chat.send('Hello', { settings: { provider, model: 'selected', effort: 'ultra' } }), 'Reply')
  await chat.send('Switch', { settings: { provider, model: 'unlisted', effort: 'ultra' } })
  assert.equal(threads.length, 1)
  const { model_providers, agents } = threads[0].config as { model_providers: Record<string, Params>; agents: Params }
  assert.deepEqual(agents, { default_subagent_reasoning_effort: 'ultra' })
  assert.deepEqual(model_providers[provider].http_headers, headers)
  assert.equal(model_providers[provider].experimental_bearer_token, undefined)
  assert.equal(threads[0].model, 'selected')
})

test('custom header values are redacted from provider errors', async t => {
  const provider = 'graphit_5c96168e-fb68-4fd4-8f04-175ec93306b0'
  const headers = { 'X-API-Key': 'dummy-custom', Authorization: 'ApiKey dummy' }
  appServer(t, { 'thread/start': () => ({ error: { message: 'Rejected: dummy-custom, dummy' } }) })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const chat = createChat(cwd, controller.signal, respond, {
    resolveProvider: () => ({ name: 'Gateway', baseUrl: 'https://example.com/v1', headers }),
  })
  await assert.rejects(chat.send('Hello', { settings: { provider, model: 'selected' } }),
    { message: 'Rejected: [redacted], [redacted]' })
})

test('provider errors redact the saved key before reaching the chat', async t => {
  const provider = 'graphit_5c96168e-fb68-4fd4-8f04-175ec93306b0'
  const apiKey = 'dummy-secret'
  appServer(t, { 'thread/start': () => ({ error: { message: 'Rejected: ' + apiKey } }) })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const chat = createChat(cwd, controller.signal, respond, {
    resolveProvider: () => ({ name: 'Gateway', model: 'local', baseUrl: 'https://example.com/v1', apiKey }),
  })
  await assert.rejects(chat.send('Hello', { settings: { provider } }), { message: 'Rejected: [redacted]' })
})

test('existing named Codex providers keep using Codex configuration', async t => {
  const { threads } = appServer(t)
  const controller = new AbortController()
  t.after(() => controller.abort())
  const chat = createChat(cwd, controller.signal, respond)
  assert.equal(await chat.send('Hello', { settings: { provider: 'graphit_local', model: 'local' } }), 'Reply')
  assert.equal(threads[0].modelProvider, 'graphit_local')
  assert.equal(threads[0].config, undefined)
})

test('Quick Chat and explicit nodes refuse to send if Codex starts with a different provider', async t => {
  const { turns } = appServer(t, {
    'thread/start': () => ({ result: { cwd, thread: { id: 'root' }, modelProvider: 'unexpected' } }),
  })
  const chat = createChat(cwd, t.signal, respond)
  t.after(() => chat.close())
  const settings = { provider: 'graphit_local', model: 'local' }
  await assert.rejects(chat.send('Private', { settings }), /selected provider/i)
  await assert.rejects(runNode(cwd, 'Private', t.signal, respond, { settings }), /selected provider/i)
  assert.deepEqual(turns, [])
})

test('Quick Chat keeps echoed credentials out of streamed and completed replies', async t => {
  const provider = 'graphit_5c96168e-fb68-4fd4-8f04-175ec93306b0'
  const saved = { name: 'Gateway', baseUrl: 'https://example.com/v1', apiKey: 'dummy-key',
    headers: { 'X-API-Key': 'dummy-header' } }
  const text = 'Gateway echoed dummy-key and dummy-header'
  appServer(t, {}, send => {
    const params = { threadId: '1', turnId: 'turn' }
    const item = { id: 'answer', type: 'agentMessage', phase: 'final_answer' }
    send({ method: 'item/started', params: { ...params, item } })
    send({ method: 'item/agentMessage/delta', params: { ...params, itemId: item.id, delta: text } })
    send({ method: 'item/completed', params: { ...params, item: { ...item, text } } })
    send({ method: 'turn/completed', params: { ...params, turn: { status: 'completed' } } })
  })
  const streamed: string[] = []
  const chat = createChat(cwd, t.signal, respond, {
    resolveProvider: () => saved,
    onProgress: event => { if (event.kind === 'answer') streamed.push(event.text) },
  })
  t.after(() => chat.close())
  const reply = await chat.send('Hello', { settings: { provider, model: 'local' } })
  assert.match(streamed.join(''), /Gateway echoed/)
  assert.match(reply, /Gateway echoed/)
  assert.doesNotMatch([...streamed, reply].join('\n'), /dummy-key|dummy-header/)
})
