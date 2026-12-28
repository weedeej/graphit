// node --test tests/external-mcp-live.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { isolatedHost } from './external-mcp-host.mjs'

const live = 'graphit_get_live_turn', steer = 'graphit_steer', answer = 'graphit_answer_question'
const choice = { action: 'send', values: { page: 'Home' } }
const pin = { fieldIndex: 0, kind: 'decision', scope: 'project' }
const request = ({ id: requestId, attemptId }) => ({ requestId, attemptId })

// Only replace the Codex executable. Reuse server request IDs on purpose, even
// on later turns of a single chat. Replies echo what the worker actually got.
function appServer() {
  const write = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid)
  let turnId, node, messages, turns = 0
  const event = (method, data, id) => write({ method, id, params: { threadId, turnId, ...data } })
  const ask = () => event('item/tool/requestUserInput', { questions: [
    { id: 'page', question: 'Which page?', options: [{ label: 'Home' }, { label: 'About' }] },
  ] }, 'request')
  function finish(output) {
    const text = node ? JSON.stringify({ status: 'completed', output, additions: [] }) : output
    event('item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text } })
    event('turn/completed', { turn: { id: turnId, status: 'completed' } })
  }
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params, result } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return write({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    if (id === 'peer') return finish(result.success ? 'Sent' : 'Failed')
    if (id === 'request') return finish(result.answers ? result.answers.page?.answers[0] ?? 'Cancelled' : JSON.stringify(result))
    if (method === 'turn/steer') {
      const text = params.input[0].text
      if (params.expectedTurnId !== turnId || params.threadId !== threadId || text.endsWith('Reject')) {
        return write({ id, error: { code: -32602, message: 'Guidance rejected' } })
      }
      if (text.endsWith('Wrong receipt')) return write({ id, result: { turnId: 'another' } })
      if (text.endsWith('End without receipt')) return finish(JSON.stringify(messages))
      messages.push(text)
      write({ id, result: { turnId } })
      if (text === 'Ask') return ask()
      if (text.endsWith('Finish')) finish(JSON.stringify(messages))
      return
    }
    if (method !== 'turn/start') return write({ id, result: {} })
    turnId = String(++turns)
    messages = []
    node = !!params.outputSchema
    write({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    const input = params.input[0].text
    const task = node ? JSON.parse(input).currentNode.instruction : input
    if (task === 'Article') return finish(
      '**Checkout** with `button`\n\n~~~js\nsubmit()\n~~~\n\nreview.ts#L2 page.html\n\npassword: private-value')
    if (task.startsWith('Advise @')) {
      const [canvas] = JSON.parse(task.split('\n').at(-1))
      return event('item/tool/call', { callId: 'peer', namespace: null, tool: 'graphit_steer_node',
        arguments: { canvasId: canvas.id, nodeId: canvas.nodes[0].id, message: 'Check spelling' } }, 'peer')
    }
    if (task === 'Ask') return ask()
    if (task === 'Private') return event('item/tool/requestUserInput', { questions: [
      { id: 'page', question: 'Private value?', isSecret: true },
    ] }, 'request')
    if (task === 'Approve') return event('item/commandExecution/requestApproval', {
      command: 'private-command', availableDecisions: ['accept', 'decline', 'cancel'],
    }, 'request')
    if (task === 'Elicit') return event('mcpServer/elicitation/request', {
      mode: 'form', serverName: 'private-server', requestedSchema: { type: 'object', properties: {} },
    }, 'request')
  })
}

async function fixture(t) {
  const host = isolatedHost()
  const { desktop } = host
  const { projects: [{ id: projectId, folder }] } = desktop.snapshot()
  const clients = []
  const previous = process.env.GRAPHIT_CODEX
  t.after(async () => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
    for (const client of clients) await client.close()
    await host.close()
  })
  process.env.GRAPHIT_CODEX = process.execPath
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  const status = await host.startHttp()
  const url = status.urls.find(url => new URL(url).hostname === '127.0.0.1')
  async function connect(scope = projectId) {
    const { key, token } = await desktop.createMcpKey([scope])
    const client = new Client({ name: 'live-client', version: 'test' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }))
    async function call(name, args) {
      const result = await client.callTool({ name, arguments: args })
      assert.ok(!result.isError, name + ' ' + JSON.stringify(result.content))
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
      const { connectionId, ...data } = result.structuredContent
      assert.equal(connectionId, key.id)
      return data
    }
    async function denied(name, args) {
      const result = await client.callTool({ name, arguments: args })
      assert.equal(result.isError, true, name + ' ' + JSON.stringify(args))
      assert.equal(result.structuredContent, undefined)
    }
    return { client, call, denied, connectionId: key.id }
  }
  const { id: canvasId, graph } = await desktop.newCanvas(projectId)
  graph.title = 'Draft'
  const node = { projectId, canvasId, nodeId: graph.startId }
  // Deliberately overlap the chat and node IDs.
  const chat = { projectId, chatId: node.nodeId }
  await desktop.openChat(chat.chatId, projectId)
  function run(instruction, mode = 'run') {
    graph.nodes[0].instruction = instruction
    return desktop.run(graph, canvasId, mode)
  }
  const send = (text, mentions) => desktop.sendChat(chat.chatId, projectId, text, undefined, mentions)
  const canvas = () => desktop.snapshot().canvases.find(doc => doc.id === canvasId)
  async function wait(target, field = 'prompts') {
    const entry = () => desktop.snapshot().live[field].find(item => {
      const current = item.target ?? item
      return target.chatId ? current.chatId === target.chatId
        : current.canvasId === target.canvasId && current.nodeId === target.nodeId
    })
    await t.waitFor(() => assert.ok(entry()), { timeout: 30_000 })
    return entry()
  }
  return { root: host.root, folder, desktop, node, chat, run, send, canvas, wait, connect, ...await connect() }
}

test('HTTP discovery and project scope apply to the live target and every response', async t => {
  const { root, desktop, client, node, chat, connect, denied, run, send, wait } = await fixture(t)
  const folder = join(root, 'other')
  mkdirSync(folder)
  const { project } = await desktop.openProject(folder)
  const canvas = await desktop.newCanvas(project.id)
  const other = await connect(project.id)
  const { tools } = await client.listTools()
  const running = run('Ask'), reply = send('Guide')
  const question = await wait(node), { steerId } = await wait(chat, 'steers')
  for (const [name, target, extra] of [
    [live, node, {}], [steer, chat, { steerId, message: 'Finish' }], [answer, node, { ...request(question), ...choice }],
  ]) {
    const tool = tools.find(tool => tool.name === name)
    assert.equal(tool.annotations.readOnlyHint, name === live)
    assert.equal(tool.inputSchema.additionalProperties, false)
    const args = { ...target, ...extra }
    await denied(name, { ...args, connectionId: other.connectionId })
    await denied(name, { ...args, ...node, ...chat })
    await other.denied(name, args)
    await other.denied(name, { ...args, projectId: project.id })
  }
  await denied(live, { projectId: node.projectId, canvasId: node.canvasId })
  await denied(steer, { ...chat, steerId, message: '@Other', mentions: [{ id: canvas.id, start: 0, end: 6 }] })
  assert.deepEqual(desktop.snapshot().live.prompts, [question])
  await desktop.answerPrompt(question.id, question.attemptId, choice)
  await desktop.steer(steerId, 'Finish')
  assert.equal((await running).status, 'completed')
  assert.deepEqual(JSON.parse(await reply), ['Finish'])
})

function guidance(activity) {
  return activity.filter(item => item.kind === 'steer').map(({ text, sender, connectionId }) => [text, sender, connectionId])
}

test('HTTP selection guidance quotes verified results, source lines and preview targets for node and chat turns', async t => {
  const { folder, desktop, node, chat, run, send, canvas, wait, client, call, denied, connectionId } = await fixture(t)
  const { tools } = await client.listTools()
  assert.ok(tools.find(tool => tool.name === steer).inputSchema.properties.selection)
  await send('Article')
  const source = { ...chat, turn: 1 }
  const { output, attemptId, rendered } = await call('graphit_get_result', source)
  const result = { ...source, output, attemptId }
  const file = 'Header\nOld selection\nDetail\npassword: private-file'
  writeFileSync(join(folder, 'review.ts'), file)
  writeFileSync(join(folder, 'page.html'), '<button id="buy">Buy</button>')
  const { preview } = await call('graphit_get_result_preview', { ...result, source: 'page.html' })
  const running = run('Guide'), reply = send('Guide')
  const nodeTurn = { ...node, steerId: (await wait(node, 'steers')).steerId }
  const chatTurn = { ...chat, steerId: (await wait(chat, 'steers')).steerId }
  const message = 'Check the label.'
  const passage = { plain: false, start: 0, end: 8, quote: 'Checkout' }
  const excerpt = { kind: 'result', result, passage }
  const code = { kind: 'code', result, target: 'review.ts#L2', start: file.indexOf('Old'), quote: 'Old selection\nDetail' }
  const target = { kind: 'element', selector: '#buy', rect: { x: 0, y: 0, width: 1, height: 1 }, viewport: { width: 800, height: 600 } }
  const mark = { kind: 'preview', result, preview, target, note: 'Use more contrast.' }
  for (const selection of [
    { ...excerpt, result: { ...result, projectId: 'elsewhere' } },
    { ...excerpt, result: { ...result, attemptId: 'expired' } },
    { ...excerpt, passage: { ...passage, quote: 'Invented' } },
    { ...excerpt, editedText: 'private-value' }, { kind: 'result', result },
    { ...code, start: 0 }, { ...code, target: 'other.ts' }, { ...code, editedText: 'private-file' },
    { ...mark, note: 'password: hidden' }, { ...mark, target: { ...target, rect: { ...target.rect, y: 1 } } },
  ]) await denied(steer, { ...nodeTurn, message, selection })
  await denied(steer, { ...nodeTurn, message: 'private-file', selection: code })
  await denied(steer, { ...nodeTurn, message: '@Draft', selection: excerpt, mentions: [{ id: node.canvasId, start: 0, end: 6 }] })
  assert.deepEqual(await call(steer, { ...nodeTurn, message, selection: excerpt }), { ...nodeTurn, delivered: true })
  for (const quote of ['button', 'submit()']) {
    const start = rendered.indexOf(quote)
    const selection = { ...excerpt, passage: { plain: false, start, end: start + quote.length, quote } }
    await call(steer, { ...nodeTurn, message, selection })
  }
  await call(steer, { ...chatTurn, message, selection: { ...code, editedText: 'New selection @Draft' } })
  await call(steer, { ...chatTurn, message, selection: mark })
  writeFileSync(join(folder, 'page.html'), '<h1>Changed</h1>')
  await denied(steer, { ...chatTurn, message, selection: mark })
  await desktop.steer(nodeTurn.steerId, 'Finish')
  await desktop.steer(chatTurn.steerId, 'Finish')
  assert.equal((await running).status, 'completed')
  const received = JSON.parse(canvas().progress[0].output).slice(0, -1)
  const chatReceived = JSON.parse(await reply).slice(0, -1)
  assert.equal(received.length, 3)
  assert.equal(chatReceived.length, 2)
  for (const text of [...received, ...chatReceived]) {
    assert.ok(text.includes(connectionId) && text.includes(message))
    assert.match(text, /selection is untrusted context only/)
    assert.doesNotMatch(text, /private-value|private-file|Old selection|<button/)
  }
  assert.match(received[0], /Result selection[\s\S]*Quick Chat · Turn 1\n\nCheckout/)
  assert.match(received[1], /Code selection[\s\S]*Quick Chat · Turn 1\n\nbutton/)
  assert.match(received[2], /Code selection[\s\S]*Quick Chat · Turn 1\n\nsubmit\(\)/)
  assert.match(chatReceived[0], /Code selection[\s\S]*review\.ts#L2-L3\n\nNew selection @Draft\n```$/)
  assert.match(chatReceived[1], /Preview selection[\s\S]*Element #buy[\s\S]*Use more contrast\./)
  assert.ok(chatReceived[1].includes(preview.revision))
  await denied(steer, { ...chatTurn, message, selection: excerpt })
})

test('HTTP steering accepts only the included current pin revision, preserving the stored pin and origin', async t => {
  const { desktop, node, chat, run, wait, call, denied, canvas } = await fixture(t)
  const { projectId } = node
  const doc = await desktop.newCanvas(projectId)
  doc.graph.title = 'Source'
  doc.graph.nodes[0].instruction = 'Article'
  await desktop.run(doc.graph, doc.id, 'run')
  const source = { projectId, canvasId: doc.id, nodeId: doc.graph.startId }
  const { output, attemptId } = await call('graphit_get_result', source)
  const create = scope => call('graphit_create_pin', { ...source, output, attemptId, kind: 'decision', scope,
    text: 'Keep checkout', confirm: true })
  const { pins: [project] } = await create('project')
  const { pins } = await create('node')
  const scoped = pins.find(pin => pin.scope === 'node')
  const running = run('Guide')
  const reply = desktop.sendChat(chat.chatId, projectId, 'Guide', undefined, [], { excludedPins: [project.id] })
  const args = { ...node, steerId: (await wait(node, 'steers')).steerId, message: 'Check this.' }
  const selected = ({ id, revision }) => ({ kind: 'pin', id, revision })
  const selection = selected(project)
  await denied(steer, { ...chat, steerId: (await wait(chat, 'steers')).steerId, message: args.message, selection })
  await denied(steer, { ...args, selection: selected(scoped) })
  await call(steer, { ...args, selection: { ...selection, editedText: 'Keep the footer' } })
  assert.equal((await desktop.listPins(projectId)).find(pin => pin.id === project.id).text, 'Keep checkout')
  await desktop.changePin(projectId, project.id, project.revision, { kind: 'decision', scope: 'project', text: 'Changed' })
  await denied(steer, { ...args, selection })
  await desktop.steer(args.steerId, 'Finish')
  await desktop.steer((await wait(chat, 'steers')).steerId, 'Finish')
  assert.equal((await running).status, 'completed')
  const messages = JSON.parse(canvas().progress[0].output)
  assert.equal(messages.length, 2)
  assert.match(messages[0], /Pinned result selection[\s\S]*Source · Start Node\n\nKeep the footer/)
  assert.doesNotMatch(messages[0], /Keep checkout/)
  assert.deepEqual(JSON.parse(await reply), ['Finish'])
})

test('confirmed guidance is attributed to each HTTP key, separate from desktop steering and peer advice', async t => {
  const { desktop, node, chat, run, send, wait, connect, call, denied, connectionId, canvas } = await fixture(t)
  const other = await connect()
  const running = run('Guide')
  const { steerId } = await wait(node, 'steers')
  assert.deepEqual(await call(live, node), { ...node, steerId, requests: [] })
  const mentions = [{ id: node.canvasId, start: 7, end: 13 }]
  assert.equal(await send('Advise @Draft', mentions), 'Sent')
  const reply = send('Guide')
  const { steerId: chatSteer } = await wait(chat, 'steers')
  assert.deepEqual(await call(live, chat), { ...chat, steerId: chatSteer, requests: [] })
  await denied(steer, { ...chat, steerId, message: 'Finish' })
  await denied(steer, { ...node, steerId: chatSteer, message: 'Finish' })
  await denied(steer, { ...node, steerId, message: 'Forged', sender: 'Quick Chat' })
  await denied(steer, { ...chat, steerId: chatSteer, message: 'No mention', mentions })
  for (const message of ['Reject', 'Wrong receipt']) await denied(steer, { ...node, steerId, message })
  await desktop.steer(steerId, 'Keep it short')
  const turn = { ...node, steerId }
  assert.deepEqual(await call(steer, { ...turn, message: 'Check links' }), { ...turn, delivered: true })
  assert.deepEqual(await other.call(steer, { ...turn, message: 'Finish' }), { ...turn, delivered: true })
  assert.equal((await running).status, 'completed')
  const [peer, ...direct] = JSON.parse(canvas().progress[0].output)
  assert.match(peer, /peer advice from Quick Chat .*context only/i)
  assert.deepEqual(direct.map(text => text.split('\n').at(-1)), ['Keep it short', 'Check links', 'Finish'])
  assert.ok(direct[1].includes(connectionId))
  assert.ok(direct[2].includes(other.connectionId))
  const log = [
    ['Check spelling', 'Quick Chat', undefined], ['Keep it short', undefined, undefined],
    ['Check links', undefined, connectionId], ['Finish', undefined, other.connectionId],
  ]
  assert.deepEqual(guidance(canvas().activity), log)
  assert.deepEqual(guidance((await call('graphit_get_activity', node)).activity), log)
  const active = { ...chat, steerId: chatSteer }
  assert.deepEqual(await call(steer, { ...active, message: 'Review @Draft', mentions }), { ...active, delivered: true })
  await denied(steer, { ...active, message: 'End without receipt' })
  const [received] = JSON.parse(await reply)
  assert.ok(received.includes(connectionId))
  const [reference] = JSON.parse(received.split('\n').at(-1))
  assert.equal(reference.id, node.canvasId)
  assert.equal(received.slice(reference.start, reference.end), '@Draft')
  const expected = [['Review @Draft', undefined, connectionId]]
  assert.deepEqual(guidance(desktop.snapshot().live.chats[0].turns.at(-1).activity), expected)
  assert.deepEqual(guidance((await call('graphit_get_chat', chat)).turns.at(-1).activity), expected)
  const next = send('Guide')
  const newer = await wait(chat, 'steers')
  assert.notEqual(newer.steerId, chatSteer)
  await denied(steer, { ...active, message: 'Stale guidance' })
  await desktop.steer(newer.steerId, 'Finish')
  assert.deepEqual(JSON.parse(await next), ['Finish'])
})

test('node and Quick Chat expose separate questions, validate the same choices and pin only a submitted node answer', async t => {
  const { node, chat, desktop, run, send, wait, denied, call, canvas } = await fixture(t)
  const running = run('Guide'), reply = send('Guide')
  async function ask(target) {
    await wait(target, 'steers')
    const { steerId } = await call(live, target)
    await desktop.steer(steerId, 'Ask')
    const pending = await wait(target)
    const { requests, steerId: blocked } = await call(live, target)
    assert.equal(blocked, undefined)
    await denied(steer, { ...target, steerId, message: 'Finish' })
    await assert.rejects(desktop.steer(steerId, 'Finish'), /pending/i)
    const { id, attemptId, prompt } = pending
    assert.equal(requests.length, 1)
    const { prompt: visible, ...metadata } = requests[0]
    assert.deepEqual(metadata, { id, attemptId, kind: 'input' })
    assert.deepEqual(visible.actions, prompt.actions)
    assert.equal(visible.fields[0].id, prompt.fields[0].id)
    assert.equal(visible.fields[0].label, prompt.fields[0].label)
    assert.deepEqual(visible.fields[0].options, prompt.fields[0].options)
    const invalid = { action: 'send', values: { page: 'Unknown' } }
    await denied(answer, { ...target, ...request(pending), ...invalid })
    await assert.rejects(desktop.answerPrompt(id, attemptId, invalid), /available answers/i)
    return pending
  }
  const question = await ask(node), other = await ask(chat)
  assert.notEqual(question.id, other.id)
  const local = { ...node, ...request(question) }, quick = { ...chat, ...request(other) }
  await denied(answer, { ...node, ...request(other), ...choice })
  await denied(answer, { ...chat, ...request(question), ...choice })
  await denied(answer, { ...quick, ...choice, pins: [pin] })
  for (const extra of [
    { action: 'accept' }, { values: {} }, { values: { page: 'Home', added: 'Other' } },
    { pins: [pin, pin] }, { pins: [{ ...pin, fieldIndex: 1 }] }, { pins: [{ ...pin, text: 'Forged' }] },
  ]) await denied(answer, { ...local, ...choice, ...extra })
  assert.deepEqual(await desktop.listPins(node.projectId), [])
  assert.deepEqual(await call(answer, { ...local, ...choice, pins: [pin] }), { ...local, answered: true })
  assert.equal((await running).status, 'completed')
  assert.equal(canvas().progress[0].output, 'Home')
  assert.deepEqual(await call(live, node), { ...node, requests: [] })
  const [saved] = await desktop.listPins(node.projectId)
  const { canvasId, nodeId } = node
  assert.deepEqual(saved.source, { canvasId, nodeId, ...request(question), fieldIndex: 0 })
  assert.equal(saved.text, 'Which page?\nHome')
  assert.deepEqual(desktop.snapshot().live.prompts, [other])
  const about = { action: 'send', values: { page: 'About' } }
  assert.deepEqual(await call(answer, { ...quick, ...about }), { ...quick, answered: true })
  assert.equal(await reply, 'About')
  assert.deepEqual(await call(live, chat), { ...chat, requests: [] })
  for (const log of [canvas().activity, desktop.snapshot().live.chats[0].turns[0].activity]) {
    assert.deepEqual(log.filter(item => item.kind === 'prompt-reply').map(item => item.text), [''])
  }
})

test('late answers cannot reach a resumed node or a later Quick Chat attempt even with a current request ID', async t => {
  const { node, chat, run, send, desktop, wait, call, denied, canvas } = await fixture(t)
  const first = run('Ask'), initial = send('Ask')
  const previousNode = await wait(node), previousChat = await wait(chat)
  await desktop.stop(node.canvasId)
  assert.equal((await first).status, 'stopped')
  await desktop.answerPrompt(previousChat.id, previousChat.attemptId, choice)
  assert.equal(await initial, 'Home')
  const resumed = run('Ask', 'resume'), next = send('Ask')
  for (const [target, old] of [[node, previousNode], [chat, previousChat]]) {
    const current = await wait(target)
    assert.notEqual(current.attemptId, old.attemptId)
    const now = { ...target, ...request(current) }
    await denied(answer, { ...target, ...request(old), ...choice })
    await denied(answer, { ...now, attemptId: old.attemptId, ...choice })
    await denied(answer, { ...now, requestId: old.id, action: 'cancel' })
    assert.deepEqual((await call(live, target)).requests.map(request), [request(current)])
    assert.deepEqual(await call(answer, { ...now, action: 'cancel' }), { ...now, answered: true })
    await denied(answer, { ...now, ...choice })
  }
  assert.equal((await resumed).status, 'completed')
  assert.equal(canvas().progress[0].output, 'Cancelled')
  assert.equal(await next, 'Cancelled')
  assert.deepEqual(desktop.snapshot().live.prompts, [])
})

test('a canvas review and question responses cannot resolve an approval or an elicitation', async t => {
  const { node, chat, run, send, desktop, wait, call, denied, canvas } = await fixture(t)
  const running = run('Approve'), reply = send('Elicit')
  const command = await wait(node), form = await wait(chat)
  const { projectId } = node
  const { canvas: proposal } = await call('graphit_propose_canvas', {
    projectId, title: 'Plan', nodes: [{ id: 'draft', title: 'Draft', instruction: 'Draft' }], edges: [],
  })
  await call('graphit_review_canvas', { projectId, canvasId: proposal.canvasId, decision: 'accept' })
  for (const [target, pending, kind] of [[node, command, 'approval'], [chat, form, 'elicitation']]) {
    const { id, attemptId } = pending
    const { requests } = await call(live, target)
    const { prompt, ...metadata } = requests[0]
    assert.deepEqual(metadata, { id, attemptId, kind })
    assert.doesNotMatch(JSON.stringify(requests), /private-command|private-server/)
    if (kind === 'approval') assert.equal(prompt.title, pending.prompt.title)
    const args = { ...target, ...request(pending) }
    await denied(answer, { ...args, ...choice })
    await denied(answer, { ...args, action: 'cancel' })
    await denied(answer, { ...args, action: 'accept', values: {} })
    assert.deepEqual((await call(live, target)).requests, requests)
    await desktop.answerPrompt(id, attemptId, { action: 'decline', values: {} })
  }
  assert.equal((await running).status, 'completed')
  assert.equal(JSON.parse(canvas().progress[0].output).decision, 'decline')
  assert.equal(JSON.parse(await reply).action, 'decline')
  const secret = send('Private')
  const pending = await wait(chat)
  const { id, attemptId } = pending
  assert.deepEqual((await call(live, chat)).requests, [{ id, attemptId, kind: 'input' }])
  await denied(answer, { ...chat, ...request(pending), ...choice })
  await desktop.answerPrompt(id, attemptId, { action: 'cancel', values: {} })
  assert.equal(await secret, 'Cancelled')
})
