// node_modules/.bin/esbuild tests/codex-models.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { codexStatus, createChat, listModels, runNode } from '../src/codex'
import { runGraph } from '../src/runner'
import type { ModelSettings, Progress, UsageSnapshot } from '../src/shared'

const cwd = process.cwd()
const respond = async () => assert.fail('Unexpected Codex request')
const selected: ModelSettings = {
  model: 'other', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'daybreakBlue',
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
  playTurn?: (send: (packet: object) => void, turn: number) => void) {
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
      if (id === undefined) return
      if (method === 'thread/start') threads.push(params)
      if (method === 'turn/start') turns.push(params)
      if (replies[method]) return send({ id, ...replies[method](params) })
      const defaults: Record<string, object> = {
        'config/read': { config: {} },
        'model/list': { data: [model], nextCursor: null },
        'thread/start': { thread: { id: String(threads.length) }, cwd, model: 'base', reasoningEffort: 'low' },
      }
      send({ id, result: defaults[method] ?? {} })
      if (method !== 'turn/start') return
      if (playTurn) return playTurn(send, turns.length)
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
  await chat.send('One', selected, undefined, report)
  await chat.send('Two', {}, undefined, report)
  controller.abort()
  const first = { model: 'other', provider: 'project' }
  const second = { model: 'base', provider: 'project' }
  assert.deepEqual(updates, [
    first, { ...first, inputTokens: 8, cachedInputTokens: 4, outputTokens: 3 },
    { ...first, inputTokens: 10, cachedInputTokens: 4, outputTokens: 3 },
    second, { ...second, inputTokens: 10, cachedInputTokens: 0, outputTokens: 3 },
  ])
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
  await chat.send('Two', {}, undefined, value => { usage = value })
  assert.equal(usage.inputTokens, 9)
  assert.equal(usage.outputTokens, undefined)
  await chat.send('Three', {}, undefined, value => { usage = value })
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
  await assert.rejects(runNode(cwd, 'One', new AbortController().signal, respond, undefined,
    { provider: 'custom', model: 'requested' }, undefined, undefined, value => updates.push(value)), /interrupted/)
  assert.deepEqual(updates.at(-1), { model: 'fallback', provider: 'custom', inputTokens: 9 })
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
  const { threads, turns } = appServer(t)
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
    { model: 'other', effort: 'high', serviceTierForTurn: 'priority', cyberAccessProgram: 'daybreakBlue' },
    {},
  ])
})

test('a chat can change and clear model settings on the same thread', async t => {
  const { turns } = appServer(t)
  const controller = new AbortController()
  t.after(() => controller.abort())
  const chat = createChat(cwd, controller.signal, respond)
  assert.equal(await chat.send('First'), 'Reply')
  await chat.send('Second', selected)
  await chat.send('Third', { serviceTier: 'default', cyberAccessProgram: 'standard' })
  await chat.send('Fourth')
  assert.deepEqual(turns.map(({ input, ...params }) => params), [
    { threadId: '1' },
    { threadId: '1', model: 'other', effort: 'high', serviceTierForTurn: 'priority', cyberAccessProgram: 'daybreakBlue' },
    { threadId: '1', model: 'base', effort: 'low', serviceTierForTurn: 'default', cyberAccessProgram: 'standard' },
    { threadId: '1' },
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
  await chat.send('First', selected)
  await chat.send('Reset')
  assert.equal(turns[1].threadId, 'root')
  assert.equal(turns[1].model, 'base')
  assert.equal(turns[1].effort, 'medium')
})

test('managed chats use provider defaults, support model overrides and reject stale credentials', async t => {
  const provider = 'graphit_5c96168e-fb68-4fd4-8f04-175ec93306b0'
  const saved = { name: 'Gateway', model: 'local', baseUrl: 'https://example.com/v1', apiKey: 'dummy-secret' }
  const { turns } = appServer(t, {
    'thread/start': ({ modelProvider }) => ({ result: { cwd, thread: { id: 'root' }, modelProvider } }),
  })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const chat = createChat(cwd, controller.signal, respond, undefined, () => ({ ...saved }))
  await chat.send('Hello', { provider })
  await chat.send('Next', { provider, model: 'other' })
  await chat.send('Default', { provider })
  saved.apiKey = 'replacement'
  await assert.rejects(chat.send('Again', { provider }), /new Quick Chat/)
  assert.deepEqual(turns.map(turn => turn.model), ['local', 'other', 'local'])
})

test('managed providers without legacy defaults need a selection and send custom headers to Codex', async t => {
  const provider = 'graphit_5c96168e-fb68-4fd4-8f04-175ec93306b0'
  const headers = { 'X-API-Key': 'dummy-custom', Authorization: 'ApiKey dummy-auth' }
  const { threads } = appServer(t, {
    'thread/start': ({ modelProvider }) => ({ result: { cwd, thread: { id: 'root' }, modelProvider } }),
  })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const chat = createChat(cwd, controller.signal, respond, undefined,
    () => ({ name: 'Gateway', baseUrl: 'https://example.com/v1', headers }))
  await assert.rejects(chat.send('Hello', { provider }), /Choose a model/)
  assert.equal(await chat.send('Hello', { provider, model: 'selected' }), 'Reply')
  const { model_providers } = threads[0].config as { model_providers: Record<string, Params> }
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
  const chat = createChat(cwd, controller.signal, respond, undefined,
    () => ({ name: 'Gateway', baseUrl: 'https://example.com/v1', headers }))
  await assert.rejects(chat.send('Hello', { provider, model: 'selected' }), { message: 'Rejected: [redacted], [redacted]' })
})

test('provider errors redact the saved key before reaching the chat', async t => {
  const provider = 'graphit_5c96168e-fb68-4fd4-8f04-175ec93306b0'
  const apiKey = 'dummy-secret'
  appServer(t, { 'thread/start': () => ({ error: { message: 'Rejected: ' + apiKey } }) })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const chat = createChat(cwd, controller.signal, respond, undefined,
    () => ({ name: 'Gateway', model: 'local', baseUrl: 'https://example.com/v1', apiKey }))
  await assert.rejects(chat.send('Hello', { provider }), { message: 'Rejected: [redacted]' })
})

test('existing named Codex providers keep using Codex configuration', async t => {
  const { threads } = appServer(t)
  const controller = new AbortController()
  t.after(() => controller.abort())
  const chat = createChat(cwd, controller.signal, respond)
  assert.equal(await chat.send('Hello', { provider: 'graphit_local', model: 'local' }), 'Reply')
  assert.equal(threads[0].modelProvider, 'graphit_local')
  assert.equal(threads[0].config, undefined)
})
