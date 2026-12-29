// node --test tests/external-mcp-chat.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { isolatedHost } from './external-mcp-host.mjs'

const open = 'graphit_open_chat', get = 'graphit_get_chat', send = 'graphit_send_chat'
const follow = 'graphit_follow_chat', close = 'graphit_close_chat'

// Only the executable is simulated. A desktop question holds the streamed
// response open while clients reconnect and try conflicting sends.
function appServer() {
  const write = packet => console.log(JSON.stringify(packet))
  const threadId = 'chat'
  let turn = 0
  const event = (method, data, id) => write({ method, id, params: { threadId, turnId: String(turn), ...data } })
  const reply = { id: 'reply', type: 'agentMessage', phase: 'final_answer' }
  const review = kind => event('item/completed', { item: {
    type: 'subAgentActivity', id: kind, kind, agentThreadId: 'reviewer', agentPath: '/root/Ada',
  } })
  function finish(text) {
    event('item/completed', { item: { ...reply, text } })
    event('turn/completed', { turn: { id: String(turn), status: 'completed' } })
  }
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params, result } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') {
      return write({ id, result: { thread: { id: threadId }, modelProvider: params.modelProvider ?? 'openai',
        model: params.model ?? 'gpt-5.4-mini', cwd: process.cwd() } })
    }
    if (id === 'question') {
      review('completed')
      return finish('Page ' + result.answers.page.answers[0])
    }
    if (method !== 'turn/start') return write({ id, result: {} })
    write({ id, result: { turn: { id: String(++turn), status: 'inProgress' } } })
    const input = params.input.map(item => item.text)
    if (input[0] === 'Measured') {
      const total = { inputTokens: 12 * turn, cachedInputTokens: 2 * turn, outputTokens: 4 * turn }
      event('thread/tokenUsage/updated', { tokenUsage: { total } })
    }
    if (params.outputSchema) return finish(JSON.stringify({ status: 'completed', output: 'Palette reference', additions: [] }))
    if (input[0] === 'Hold') {
      review('started')
      event('item/completed', { item: { ...reply, id: 'note', phase: 'commentary', text: 'Checking' } })
      event('item/started', { item: reply })
      event('item/agentMessage/delta', { itemId: reply.id, delta: 'Page ' })
      return event('item/tool/requestUserInput', { questions: [{ id: 'page', question: 'Which page?' }] }, 'question')
    }
    if (input[0] === 'Fail') return event('turn/completed', { turn: { id: String(turn), status: 'failed' } })
    finish(JSON.stringify({ input, model: params.model }))
  })
}

async function fixture(t) {
  const host = isolatedHost()
  const { desktop } = host
  const { projects: [{ id: projectId, folder }], canvases: [canvas] } = desktop.snapshot()
  const previous = process.env.GRAPHIT_CODEX
  const clients = []
  t.after(async () => {
    for (const client of clients) await client.close()
    await host.close()
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })
  process.env.GRAPHIT_CODEX = process.execPath
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  const status = await host.startHttp()
  const url = status.urls.find(value => new URL(value).hostname === '127.0.0.1')
  async function connect() {
    const { key, token } = await desktop.createMcpKey([projectId])
    const client = new Client({ name: 'chat-client', version: 'test' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }))
    async function call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args })
      assert.ok(!result.isError, name + ' ' + JSON.stringify(result.content))
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
      const { connectionId, ...view } = result.structuredContent
      assert.equal(connectionId, key.id)
      return view
    }
    async function denied(name, args, message = /./) {
      const result = await client.callTool({ name, arguments: args })
      assert.equal(result.isError, true, name + ' ' + JSON.stringify(args))
      assert.equal(result.structuredContent, undefined)
      assert.match(result.content[0].text, message)
    }
    async function next(view) {
      const { chatId, revision } = view
      const update = await call(follow, { projectId, chatId, afterRevision: revision })
      assert.ok(update.revision > revision)
      return update
    }
    async function settled(view) {
      while (view.turns.at(-1)?.status === 'waiting' && !view.needsInput) view = await next(view)
      return view
    }
    return { client, call, denied, next, settled }
  }
  return { host, desktop, connect, projectId, canvas, ...await connect() }
}

test('HTTP clients discover scoped Quick Chat tools and reject foreign, stale or malformed requests', async t => {
  const { host, client, projectId, desktop, call, denied } = await fixture(t)
  const { tools } = await client.listTools()
  const folder = join(host.root, 'restricted')
  mkdirSync(folder)
  const { project } = await desktop.openProject(folder)
  const canvas = await desktop.newCanvas(project.id)
  await desktop.openChat('private', project.id)
  const { chatId, revision } = await call(open, { projectId })
  const target = { projectId, chatId }
  assert.deepEqual((await call('graphit_list_targets')).chats, [target])
  const before = desktop.snapshot()
  for (const [name, args] of [[open, {}], [get, { chatId }], [send, { chatId, message: 'Test' }],
    [follow, { chatId, afterRevision: revision }], [close, { chatId }]]) {
    const tool = tools.find(tool => tool.name === name)
    assert.equal(tool.annotations.readOnlyHint, name === get || name === follow)
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.deepEqual(tool.inputSchema.required.toSorted(), Object.keys({ projectId, ...args }).sort())
    await denied(name, { ...args, projectId, connectionId: 'forged' })
    await denied(name, { ...args, projectId: project.id }, /unavailable/)
    if (name !== open) await denied(name, { ...args, projectId, chatId: 'private' }, /unavailable/)
  }
  const ref = { id: canvas.id }
  for (const patch of [
    { message: ' ' }, { modelSettings: { provider: 'missing' } }, { modelSettings: { apiKey: 'no' } },
    { mentions: [{ ...ref, start: 0, end: 5 }] }, { context: { references: [ref] } },
    { context: { excludedParents: [] } }, { context: { detachedMentions: [ref] } },
    { context: { excludedPins: ['missing'] } },
  ]) await denied(send, { ...target, message: '@Plan', ...patch })
  await denied(follow, { ...target, afterRevision: revision + 1 })
  assert.deepEqual(desktop.snapshot(), before)
  await desktop.closeChat(chatId)
  await denied(get, target)
  await denied(send, { ...target, message: 'Stale' })
  await denied(follow, { ...target, afterRevision: revision })
  await denied(close, target)
  assert.deepEqual((await call('graphit_list_targets')).chats, [])
  assert.notEqual((await call(open, { projectId })).chatId, chatId)
})

test('the desktop and HTTP clients share active messages, partial replies, questions, errors and history', async t => {
  const { projectId, desktop, call, connect, client } = await fixture(t)
  const target = { projectId, chatId: 'desktop' }
  await desktop.openChat(target.chatId, projectId)
  const initial = await call(open, { projectId })
  assert.equal(initial.chatId, target.chatId)
  assert.equal(initial.turn, 0)
  const reader = await connect()
  const accepted = await call(send, { ...target, message: 'Hold' })
  assert.equal(accepted.turn, 1)
  assert.equal(accepted.turns[0].status, 'waiting')
  assert.equal(desktop.snapshot().live.chats[0].turns[0].text, 'Hold')
  await client.close()
  const waiting = await reader.settled(await reader.next(initial))
  assert.equal(waiting.needsInput, true)
  assert.equal(waiting.turns[0].reply, 'Page ')
  assert.ok(waiting.turns[0].activity.some(item => item.text === 'Checking'))
  assert.deepEqual(waiting.turns, JSON.parse(JSON.stringify(desktop.snapshot().live.chats[0].turns)))
  const worker = turn => turn.activity.find(item => item.subagent?.lifecycle)
  const active = worker(waiting.turns[0])
  assert.equal(active.subagent.state, 'running')
  assert.equal(active.attemptId, waiting.attempts[0].attemptId)
  for (const item of [waiting.turns[0], active, waiting.attempts[0]]) {
    assert.ok(Number.isFinite(item.startedAt))
    assert.equal(item.endedAt, undefined)
  }
  await reader.denied(send, { ...target, message: 'Conflict' }, /current reply/)
  await assert.rejects(desktop.sendChat(target.chatId, projectId, 'Conflict'), /current reply/)
  const { id, attemptId } = desktop.snapshot().live.prompts[0]
  const progress = reader.next(waiting)
  await desktop.answerPrompt(id, attemptId, { action: 'send', values: { page: 'Contact' } })
  const finished = await reader.settled(await progress)
  assert.equal(finished.turns[0].reply, 'Page Contact')
  assert.equal(finished.turns[0].status, 'completed')
  assert.deepEqual(finished.turns, JSON.parse(JSON.stringify(desktop.snapshot().live.chats[0].turns)))
  const done = worker(finished.turns[0])
  assert.equal(done.subagent.id, active.subagent.id)
  assert.equal(done.subagent.state, 'completed')
  for (const item of [finished.turns[0], done, finished.attempts[0]]) assert.ok(item.endedAt >= item.startedAt)
  const desktopReply = desktop.sendChat(target.chatId, projectId, 'Hold')
  const second = await reader.settled(await reader.next(finished))
  assert.equal(second.turn, 2)
  assert.equal(second.needsInput, true)
  assert.deepEqual(second.turns[0], finished.turns[0])
  assert.notEqual(worker(second.turns[1]).attemptId, active.attemptId)
  const request = desktop.snapshot().live.prompts[0]
  await desktop.answerPrompt(request.id, request.attemptId, { action: 'send', values: { page: 'Home' } })
  assert.equal(await desktopReply, 'Page Home')
  const resumed = await connect()
  const reconnected = await resumed.next(second)
  assert.deepEqual(reconnected.turns.map(turn => turn.reply), ['Page Contact', 'Page Home'])
  const failed = await resumed.settled(await resumed.call(send, { ...target, message: 'Fail' }))
  assert.equal(failed.turns.at(-1).status, 'error')
  const recovered = await resumed.settled(await resumed.call(send, { ...target, message: 'Continue' }))
  const { input } = JSON.parse(recovered.turns.at(-1).reply)
  const history = input.find(text => text.includes('Previous Quick Chat exchanges'))
  assert.deepEqual(JSON.parse(history.split('\n').at(-1)).map(item => item.reply), ['Page Contact', 'Page Home'])
  assert.deepEqual(await reader.call(close, target), { ...target, closed: true })
  assert.deepEqual(desktop.snapshot().live.chats, [])
})

test('Quick Chat usage follows desktop and client turns without treating unknown costs as zero', async t => {
  const { projectId, desktop, call, settled } = await fixture(t)
  const initial = await call(open, { projectId })
  const target = { projectId, chatId: initial.chatId }
  assert.deepEqual(initial.usage, {})
  await desktop.sendChat(target.chatId, projectId, 'Measured')
  const first = await call(get, target)
  assert.equal(first.usage.totalTokens, 16)
  assert.equal(first.usage.cachedInputTokens, 2)
  assert.ok(first.usage.estimatedUsd > 0)
  assert.equal(first.attempts[0].turn, 1)
  assert.equal(first.attempts[0].attemptId, desktop.snapshot().live.chats[0].turns[0].usageAttempts[0].attemptId)
  const second = await settled(await call(send, { ...target, message: 'Measured' }))
  assert.deepEqual(second.attempts.map(item => item.turn), [1, 2])
  assert.equal(second.usage.totalTokens, 2 * first.usage.totalTokens)
  assert.equal(second.usage.estimatedUsd, 2 * first.usage.estimatedUsd)
  const unknown = await settled(await call(send, { ...target, message: 'Unmeasured' }))
  assert.equal(unknown.usage.estimatedUsd, undefined)
  assert.equal(unknown.attempts[0].estimatedUsd, first.usage.estimatedUsd)
})

test('Quick Chat keeps an omitted provider choice until the desktop or HTTP explicitly selects Codex defaults', async t => {
  const { projectId, desktop, call, settled } = await fixture(t)
  const [provider] = await desktop.saveProvider({ name: 'Managed', baseUrl: 'https://example.org' })
  const selected = { provider: provider.id, model: 'managed' }
  await desktop.setModelPreference(projectId, 'quickChat', selected)
  const { chatId } = await call(open, { projectId })
  const target = { projectId, chatId }
  assert.equal(JSON.parse(await desktop.sendChat(chatId, projectId, 'Continue')).model, selected.model)
  const reset = await settled(await call(send, { ...target, message: 'Use Codex', modelSettings: {} }))
  assert.deepEqual(reset.modelSettings, {})
  assert.equal(JSON.parse(reset.turns.at(-1).reply).model, undefined)

  await desktop.setChatModelSettings(chatId, projectId, selected)
  await desktop.deleteProvider(provider.id)
  await assert.rejects(desktop.sendChat(chatId, projectId, 'Stay on Managed'), /unavailable/i)
  const blocked = await settled(await call(send, { ...target, message: 'Keep this provider' }))
  assert.deepEqual(blocked.modelSettings, selected)
  assert.equal(blocked.turns.at(-1).status, 'error')
  assert.match(blocked.turns.at(-1).reply, /unavailable/i)
  const reply = await desktop.sendChat(chatId, projectId, 'Return to Codex', undefined)
  assert.equal(JSON.parse(reply).model, undefined)
  assert.equal((await call(get, target)).modelSettings, null)
})

test('HTTP sends use desktop model choices, mention ranges, linked references and project pin exclusions', async t => {
  const { projectId, desktop, call, next, settled, canvas } = await fixture(t)
  const memo = await desktop.newCanvas(projectId)
  memo.graph.nodes[0].instruction = 'Use the garden palette.'
  await desktop.save(memo.graph, memo.id)
  await desktop.run(memo.graph, memo.id, 'run')
  const doc = desktop.snapshot().canvases.find(item => item.id === memo.id)
  await desktop.pinResult(projectId,
    { canvasId: memo.id, nodeId: memo.graph.startId, attemptId: doc.usageAttempts[0].attemptId },
    doc.progress[0].output, { scope: 'project', kind: 'decision', text: 'Keep this decision' })
  const [pin] = await desktop.listPins(projectId)
  await desktop.setModelPreference(projectId, 'quickChat', { model: 'default' })
  const initial = await call(open, { projectId })
  const target = { projectId, chatId: initial.chatId }
  assert.deepEqual(initial.pins, [{ ...pin, included: true }])
  assert.deepEqual(initial.modelSettings, { model: 'default' })
  await desktop.setChatModelSettings(target.chatId, projectId, { model: 'desktop' })
  assert.deepEqual((await next(initial)).modelSettings, { model: 'desktop' })

  const message = 'See @Plan and @Docs.'
  const plan = { id: canvas.id }, docs = { id: canvas.id, nodeId: 'docs' }
  const mentions = [{ ...plan, start: 4, end: 9 }, { ...docs, start: 14, end: 19 }]
  const references = [{ id: memo.id, nodeId: memo.graph.startId }], excludedPins = [pin.id]
  const context = { references, detachedMentions: [plan], excludedPins }
  const modelSettings = { model: 'selected' }
  const first = await settled(await call(send, { ...target, message, modelSettings, mentions, context }))
  assert.deepEqual(first.submitted, { draft: { text: message, mentions }, context })
  assert.deepEqual(first.pins, [{ ...pin, included: false }])
  assert.deepEqual(desktop.snapshot().live.chats[0].settings, modelSettings)
  const received = view => JSON.parse(view.turns.at(-1).reply)
  assert.equal(received(first).model, 'selected')
  const sources = view => JSON.parse(received(view).input[0].split('\n').at(-1))
  assert.deepEqual(sources(first).map(item => item.node.id), ['docs', memo.graph.startId])
  const nextMessage = await settled(await call(send, { ...target, message: 'Again' }))
  assert.deepEqual(nextMessage.submitted, { draft: { text: 'Again', mentions: [] }, context: { references, excludedPins } })
  assert.equal(received(nextMessage).model, 'selected')
  assert.deepEqual(sources(nextMessage).map(item => item.node.id), [memo.graph.startId])
  assert.ok(!received(nextMessage).input.some(text => text.includes('Keep this decision')))
  const cleared = await settled(await call(send, { ...target, message: 'Reset', context: {} }))
  assert.equal(received(cleared).input[0], 'Reset')
  assert.ok(received(cleared).input.some(text => text.includes('Keep this decision')))
  assert.deepEqual(cleared.pins, initial.pins)
  await desktop.changePin(projectId, pin.id, pin.revision, null)
  assert.deepEqual((await next(cleared)).pins, [])
})

test('pending followers see an active close, lose revoked access and leave the reply running on timeout', async t => {
  const { projectId, host, desktop, call, settled } = await fixture(t)
  const { chatId } = await call(open, { projectId })
  const target = { projectId, chatId }
  const live = await settled(await call(send, { ...target, message: 'Hold' }))
  const args = { ...target, afterRevision: live.revision }
  assert.deepEqual(await call(follow, { ...args, timeoutMs: 1 }), live)

  // Use the public authorization callback to synchronize a pending request
  // with a close or revocation without assuming a network round-trip time.
  async function subscribe(connectionId) {
    const revoked = new AbortController()
    const ready = Promise.withResolvers()
    const server = host.server({
      connectionId, revoked: revoked.signal,
      authorize({ tool, projectId: selected }) {
        if (tool !== follow || revoked.signal.aborted) return false
        if (selected === projectId) ready.resolve()
        return selected === undefined || selected === projectId
      },
    })
    const client = new Client({ name: 'reader', version: 'test' })
    t.after(() => client.close())
    const [local, remote] = InMemoryTransport.createLinkedPair()
    await server.connect(local)
    await client.connect(remote)
    const result = client.callTool({ name: follow, arguments: args })
    await ready.promise
    return { result, revoked, client }
  }
  const reader = await subscribe('reader')
  const disconnected = await subscribe('disconnected')
  const stopped = assert.rejects(disconnected.result, /closed/i)
  await disconnected.client.close()
  await stopped
  const other = await subscribe('other')
  other.revoked.abort()
  const denied = await other.result
  assert.equal(denied.isError, true)
  assert.equal(denied.structuredContent, undefined)
  assert.deepEqual(await call(get, target), live)
  assert.deepEqual(await call(close, target), { ...target, closed: true })
  assert.deepEqual((await reader.result).structuredContent, { ...target, closed: true, connectionId: 'reader' })
  assert.deepEqual(desktop.snapshot().live.chats, [])
  assert.deepEqual(desktop.snapshot().live.prompts, [])
})
