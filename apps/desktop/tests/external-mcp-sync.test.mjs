// node --test tests/external-mcp-sync.test.mjs
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { isolatedHost } from './external-mcp-host.mjs'

// The two workers deliberately reuse the same wire request ID. Record launches
// and turns separately so a second turn on an existing thread is observable too.
function appServer() {
  const record = line => require('node:fs').appendFileSync('workers.log', line + '\n')
  record('launch')
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid), turnId = 'turn'
  const event = (method, data, id) => send({ method, id, params: { threadId, turnId, ...data } })
  let node
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params, result } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    if (method === 'turn/start') {
      const text = params.input[0].text
      node = !!params.outputSchema
      record(node ? JSON.parse(text).currentNode.instruction : text)
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      return event('item/tool/requestUserInput', { questions: [{ id: 'page', question: 'Which page?' }] }, 'question')
    }
    if (id !== 'question') return send({ id, result: {} })
    const output = result.answers.page.answers[0]
    const text = node ? JSON.stringify({ status: 'completed', output, additions: [] }) : output
    event('item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text } })
    event('turn/completed', { turn: { id: turnId, status: 'completed' } })
  })
}

async function fixture(t) {
  const host = isolatedHost()
  const { desktop } = host
  const { projects: [{ id: projectId, folder }], activeId } = host.attachDesktop()
  const previous = process.env.GRAPHIT_CODEX
  let client
  t.after(async () => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
    await client?.close()
    await host.close()
  })
  process.env.GRAPHIT_CODEX = process.execPath
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  const workers = () => readFileSync(join(folder, 'workers.log'), 'utf8').trim().split('\n').sort()
  const { urls } = await host.startHttp()
  const url = urls.find(value => new URL(value).hostname === '127.0.0.1')
  const { key, token } = await desktop.createMcpKey([projectId])
  async function connect() {
    client = new Client({ name: 'reconnecting-client', version: 'test' })
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token, Connection: 'close' } },
    }))
    const { tools } = await client.listTools()
    return async function call(name, args, error) {
      assert.ok(tools.some(tool => tool.name === name), name)
      const result = await client.callTool({ name, arguments: { projectId, ...args } })
      if (error) {
        assert.equal(result.isError, true, name)
        return assert.match(result.content[0].text, error)
      }
      assert.ok(!result.isError, name + ' ' + JSON.stringify(result.content))
      assert.equal(result.structuredContent.connectionId, key.id)
      return result.structuredContent
    }
  }
  return { host, desktop, projectId, activeId, workers, connect, disconnect: () => client.close() }
}

test('HTTP launches only reviewed revisions and locks both text commands during execution', async t => {
  const { desktop, workers, connect } = await fixture(t)
  const call = await connect()
  const { canvas: { canvasId, graph } } = await call('graphit_propose_canvas', {
    title: 'Pages',
    nodes: [
      { id: 'draft', title: 'Draft', instruction: 'Write a page.' },
      { id: 'publish', title: 'Publish', instruction: 'Publish the page.' },
    ],
    edges: [{ source: 'draft', target: 'publish' }],
  })
  const node = { canvasId, nodeId: graph.startId }
  const title = 'Choose', instruction = 'Choose a page.'
  await call('graphit_edit_node', { ...node, title })
  await call('graphit_set_node_inputs', { ...node, instruction })
  const { canvas: pending } = await call('graphit_review_canvas', { canvasId, nodeId: graph.nodes[1].id, decision: 'reject' })
  assert.deepEqual(pending.graph.nodes[0], { ...graph.nodes[0], title, instruction })
  const before = desktop.snapshot()
  await call('graphit_start_run', { canvasId, requestId: 'start' }, /pending/i)
  await call('graphit_resume_run', { canvasId, requestId: 'resume' }, /pending/i)
  await call('graphit_retry_node', { ...node, requestId: 'retry' }, /pending/i)
  assert.deepEqual(desktop.snapshot(), before)

  const reviewed = await desktop.reviewCanvas(canvasId, 'accept')
  const { runId, dispatchId } = await call('graphit_start_run', { canvasId, requestId: 'start' })
  const prompt = () => desktop.snapshot().live.prompts.find(item => item.canvasId === canvasId)
  try {
    await t.waitFor(() => assert.equal(prompt()?.nodeId, node.nodeId), { timeout: 30_000 })
    await call('graphit_edit_node', { ...node, title: 'Changed' }, /unavailable/i)
    await call('graphit_set_node_inputs', { ...node, instruction: 'Changed.' }, /unavailable/i)
    assert.deepEqual((await call('graphit_get_canvas', { canvasId })).canvas.graph, reviewed.graph)
    const { id, attemptId } = prompt()
    await desktop.answerPrompt(id, attemptId, { action: 'send', values: { page: 'Home' } })
    assert.equal((await call('graphit_wait_run', { canvasId, runId, dispatchId })).status, 'completed')
    assert.deepEqual(workers(), ['launch', instruction].sort())
  } finally {
    await desktop.stop(canvasId)
  }
})

test('HTTP reconnect reads desktop changes across a live run and Quick Chat without repeating work or switching tabs', async t => {
  const { host, desktop, projectId, activeId, workers, connect, disconnect } = await fixture(t)
  const events = [], external = []
  desktop.subscribe((...event) => events.push(event))
  host.external.subscribe((...event) => external.push(event))
  const latest = (name, source = events) => source.findLast(([channel]) => channel === name)?.[1]
  const call = await connect()
  const { canvas } = await call('graphit_propose_canvas', {
    title: 'Pages', nodes: [{ id: 'draft', title: 'Draft', instruction: 'Write.' }], edges: [],
  })
  const { canvasId, graph } = canvas
  const nodeId = graph.startId, chatId = nodeId
  const node = { canvasId, nodeId }
  assert.equal(latest('canvas-proposed').id, canvasId)
  await call('graphit_start_run', { canvasId, requestId: 'pending' }, /pending/i)
  await assert.rejects(desktop.run(graph, canvasId, 'run'), /pending/i)
  const accepted = await desktop.reviewCanvas(canvasId, 'accept')
  assert.deepEqual(latest('canvas-edited', external), accepted)
  const instruction = 'Draft a page.'
  const { canvas: edited } = await call('graphit_edit_node', { ...node, instruction })
  assert.equal(edited.pending, false)
  assert.deepEqual(latest('canvas-edited').graph, edited.graph)
  const { runId, dispatchId } = await call('graphit_start_run', { canvasId, requestId: 'launch' })
  assert.equal(latest('run-started').id, runId)
  await desktop.openChat(chatId, projectId)
  assert.equal(latest('chat-changed', external), chatId)
  const message = 'Choose a page.'
  const { turn } = await call('graphit_send_chat', { chatId, message })
  assert.equal(latest('chat-session').chat.id, chatId)
  await t.waitFor(() => assert.equal(latest('prompt')?.length, 2), { timeout: 30_000 })
  const question = latest('prompt').find(item => item.canvasId === canvasId)
  const other = latest('prompt').find(item => item.chatId === chatId)
  assert.notEqual(question.attemptId, other.attemptId)
  await disconnect()

  await desktop.answerPrompt(other.id, other.attemptId, { action: 'send', values: { page: 'About' } })
  await t.waitFor(() => assert.equal(latest('chat-ended'), chatId), { timeout: 30_000 })
  assert.deepEqual(latest('prompt', external), [question])
  const feedback = [{ start: 0, quote: 'About', plain: true, note: 'Keep this page.' }]
  await desktop.saveChatResultNotes(chatId, turn - 1, 'About', feedback)
  assert.deepEqual(latest('result-notes-changed', external), { projectId, chatId, turn, attemptId: other.attemptId })
  const before = desktop.snapshot(), eventCount = events.length
  const resumed = await connect()
  const dispatch = { canvasId, runId, dispatchId }
  const run = await resumed('graphit_get_run', dispatch)
  const { id, attemptId } = question
  assert.deepEqual(run.requests, [{ nodeId, id, attemptId, kind: 'input' }])
  const { requests } = await resumed('graphit_get_live_turn', node)
  assert.deepEqual(requests.map(({ id, attemptId }) => [id, attemptId]), [[id, attemptId]])
  const chat = await resumed('graphit_get_chat', { chatId })
  assert.deepEqual(chat.turns.map(item => [item.text, item.reply]), [[message, 'About']])
  const reply = await resumed('graphit_get_result', { chatId, turn })
  assert.equal(reply.attemptId, other.attemptId)
  assert.equal(reply.output, 'About')
  assert.deepEqual(reply.notes, feedback)
  assert.deepEqual(desktop.snapshot(), before)
  assert.equal(events.length, eventCount)

  const answer = { ...node, requestId: id, attemptId, action: 'send', values: { page: 'Home' } }
  await resumed('graphit_answer_question', { ...answer, attemptId: other.attemptId }, /no longer active/i)
  await resumed('graphit_answer_question', answer)
  assert.equal((await resumed('graphit_wait_run', dispatch)).status, 'completed')
  assert.equal(latest('run-ended'), canvasId)
  const { output, attemptId: resultId } = await resumed('graphit_get_result', node)
  assert.equal(resultId, attemptId)
  assert.equal(output, 'Home')
  const notes = [{ start: 0, quote: output, plain: true, note: 'Review the heading.' }]
  await resumed('graphit_save_result_notes', { ...node, output, attemptId, notes })
  assert.deepEqual(latest('result-notes-changed'), { ...node, attemptId })
  await disconnect()

  const revised = [{ ...notes[0], note: 'Check the title too.' }]
  await desktop.saveResultNotes(canvasId, nodeId, output, revised, attemptId)
  assert.deepEqual(external.findLast(([name]) => name === 'result-notes-changed'),
    ['result-notes-changed', { ...node, attemptId }, output, revised])
  await desktop.pinResult(projectId, { ...node, attemptId }, output,
    { kind: 'decision', scope: 'project', text: 'Use Home.' })
  const pins = await desktop.listPins(projectId)
  assert.deepEqual(external.findLast(([name]) => name === 'pins-changed'), ['pins-changed', projectId, pins])
  const savedSession = desktop.snapshot()
  assert.equal(savedSession.activeId, activeId)
  assert.deepEqual(savedSession.tabs, before.tabs)
  const reader = await connect()
  assert.deepEqual((await reader('graphit_list_pins', {})).pins, pins)
  assert.deepEqual((await reader('graphit_get_result', node)).notes, revised)
  assert.deepEqual((await reader('graphit_get_canvas', { canvasId })).canvas.graph, edited.graph)
  assert.deepEqual(desktop.snapshot(), savedSession)
  assert.deepEqual(workers(), ['launch', 'launch', instruction, message].sort())
  await disconnect()
  host.restart()
  const saved = host.desktop.snapshot().canvases.find(doc => doc.id === canvasId)
  assert.deepEqual(saved.graph, edited.graph)
  assert.equal(saved.run.dispatchId, dispatchId)
  assert.deepEqual(saved.progress[0].resultNotes, revised)
})

test('an attached desktop sees linked results withdrawn even when the downstream launch fails', async t => {
  const { host, desktop, projectId, connect } = await fixture(t)
  const call = await connect()
  const doc = target => desktop.snapshot().canvases.find(canvas => canvas.id === target.canvasId)
  const launches = []
  host.external.subscribe((channel, run) => {
    if (channel === 'run-started') launches.push(run.dispatchId)
  })
  async function create(instruction, source) {
    const { id: canvasId, graph } = await desktop.newCanvas(projectId)
    graph.nodes[0].instruction = instruction
    if (source) graph.nodes[0].context = { references: [{ id: source.canvasId, nodeId: source.nodeId }] }
    await desktop.save(graph, canvasId)
    return { canvasId, nodeId: graph.startId }
  }
  async function complete(target) {
    const run = desktop.run(doc(target).graph, target.canvasId, 'run')
    const pending = () => desktop.snapshot().live.prompts.find(item => item.canvasId === target.canvasId)
    await t.waitFor(() => assert.ok(pending()), { timeout: 30_000 })
    const { id, attemptId } = pending()
    await desktop.answerPrompt(id, attemptId, { action: 'send', values: { page: 'Home' } })
    const saved = await run
    assert.equal(saved.status, 'completed')
    assert.deepEqual(launches.splice(0), [saved.dispatchId])
  }
  const source = await create('Choose a page.')
  const linked = await create('Draft the page.', source)
  const downstream = await create('', linked)
  const changes = []
  desktop.subscribe((channel, canvas, change) => {
    if (channel === 'canvas-edited' && canvas.id === linked.canvasId && change === 'checkpoints') changes.push(canvas)
  })
  async function checkWithdrawn() {
    const saved = doc(linked)
    assert.deepEqual(saved.progress, [])
    assert.equal(saved.run.nodes[0].status, 'stale')
    assert.deepEqual(changes.splice(0), [saved])
    const run = await call('graphit_get_run', { canvasId: linked.canvasId })
    assert.equal(run.nodes[0].status, 'stale')
    assert.equal(run.nodes[0].output, undefined)
    await call('graphit_get_result', linked, /unavailable/i)
  }

  await complete(source)
  await complete(linked)
  await call('graphit_edit_node', { ...source, instruction: 'Choose a different page.' })
  const before = desktop.snapshot()
  const inspection = await call('graphit_plan_run', { canvasId: downstream.canvasId })
  assert.equal(inspection.run.available, false)
  assert.equal((await call('graphit_plan_run', linked)).retry.available, false)
  assert.deepEqual(desktop.snapshot(), before)
  assert.deepEqual(changes, [])
  await call('graphit_start_run', { canvasId: downstream.canvasId, requestId: 'blank' }, /instructions/i)
  await checkWithdrawn()

  await complete(linked)
  await complete(source)
  await call('graphit_edit_node', { ...downstream, instruction: 'Review the draft.' })
  await complete(downstream)
  await checkWithdrawn()

  await complete(linked)
  await call('graphit_edit_node', { ...source, instruction: 'Choose the first page.' })
  await call('graphit_rename_canvas', { canvasId: linked.canvasId, title: 'Draft' })
  await checkWithdrawn()

  await complete(linked)
  await call('graphit_set_model_settings', { ...linked, modelSettings: { model: 'another' } })
  await checkWithdrawn()
})
