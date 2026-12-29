// node --test tests/external-mcp-results.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { isolatedHost } from './external-mcp-host.mjs'

const get = 'graphit_get_result', save = 'graphit_save_result_notes', propose = 'graphit_propose_follow_up'
const open = 'graphit_open_result_source', preview = 'graphit_get_result_preview'
const list = 'graphit_list_pins', create = 'graphit_create_pin', edit = 'graphit_edit_pin', retire = 'graphit_retire_pin'
const output = '**Review** the footer.\n\n[wrong.html](review.ts#L2) [Guide](https://example.org/guide)\n\n' +
  '[label.html][reference]\n\n[reference]: report.ts\n\n' +
  'page.html tile.png fake.webp ../outside.txt\n\n~~~html\n<button>OK</button>\n~~~\n\nRead README\nbefore editing.\n\npassword: example-value'
const plain = { quote: 'footer', start: output.indexOf('footer'), plain: true, note: 'Check spacing' }
const rendered = { quote: 'Review', start: 0, end: 6, plain: false, note: 'Revisit this' }
const instruction = 'Explain the layout.'
const draft = { kind: 'decision', scope: 'project', text: 'Keep the footer.' }
const addition = { title: 'Label', description: 'Added a label' }
const graph = {
  title: 'Report', startId: 'review', edges: [],
  nodes: [{ id: 'review', title: 'Pages', instruction: 'Inspect the pages.', x: 0, y: 0 }],
}

// Report identical text from each attempt and chat turn. Only Codex and
// the web launch are simulated. Use the real desktop and HTTP server.
function appServer(output, addition) {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = 'review'
  let turn = 0
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({
      id, result: { thread: { id: threadId }, cwd: process.cwd(), modelProvider: params.modelProvider },
    })
    if (method !== 'turn/start') return send({ id, result: {} })
    const turnId = String(++turn)
    const event = (method, data) => send({ method, params: { threadId, turnId, ...data } })
    const complete = item => event('item/completed', { item })
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    const test = { id: 'test', type: 'commandExecution', command: 'npm test -- hidden-argument' }
    event('item/started', { item: { ...test, status: 'inProgress' } })
    complete({ ...test, status: 'failed', exitCode: 1 })
    if (params.input[0].text === 'Second') {
      const worker = { type: 'subAgentActivity', agentThreadId: 'worker', agentPath: '/root/Ada' }
      complete({ ...worker, id: 'begin', kind: 'started' })
      complete({ ...worker, id: 'end', kind: 'failed' })
    }
    if (params.input[0].text === 'Worker checks') {
      const worker = { threadId: 'worker', turnId: 'child' }
      event('thread/started', { thread: { id: worker.threadId, parentThreadId: threadId, agentNickname: 'Ada' } })
      event('turn/started', { ...worker, turn: { id: worker.turnId, status: 'inProgress' } })
      event('item/started', { ...worker, item: { ...test, status: 'inProgress' } })
      event('item/completed', { ...worker, item: { ...test, status: 'completed', exitCode: 0 } })
      // An unrelated parent tool can have the same display text.
      complete({ id: 'other', type: 'dynamicToolCall', tool: 'Subagent Ada · Run npm test', status: 'completed' })
      return event('item/started', { ...worker, item: {
        id: 'lint', type: 'commandExecution', command: 'npm run lint -- hidden-argument', status: 'inProgress',
      } })
    }
    if (params.input[0].text === 'Hold') return
    if (params.input[0].text === 'Fail') return event('turn/completed', {
      turn: { id: turnId, status: 'failed', error: { message: 'Could not inspect the page.' } },
    })
    const changes = [{ path: 'review.ts', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-Old\n+New\n' }]
    complete({ id: 'edit', type: 'fileChange', status: 'completed', changes })
    const text = params.outputSchema ? JSON.stringify({ status: 'completed', output, additions: [addition] }) : output
    complete({ id: 'reply', type: 'agentMessage', phase: 'final_answer', text })
    event('turn/completed', { turn: { id: turnId, status: 'completed' } })
  })
}

async function fixture(t) {
  const launches = []
  const host = isolatedHost(undefined, async url => { launches.push(url) })
  const { desktop } = host
  const { projects: [{ id: projectId, folder }] } = desktop.snapshot()
  const previous = process.env.GRAPHIT_CODEX
  const clients = []
  t.after(async () => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
    for (const client of clients) await client.close()
    await host.close()
  })
  process.env.GRAPHIT_CODEX = process.execPath
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')(' +
    JSON.stringify(output) + ',' + JSON.stringify(addition) + ')')
  const { id: canvasId } = await desktop.newCanvas(projectId)
  const target = { projectId, canvasId, nodeId: graph.startId }
  const canvas = (id = canvasId) => host.desktop.snapshot().canvases.find(item => item.id === id)
  await desktop.save(graph, canvasId)
  assert.equal((await desktop.run(graph, canvasId, 'run')).status, 'completed')
  const exact = { ...target, output, attemptId: canvas().usageAttempts[0].attemptId }
  async function connect(scope = projectId) {
    const status = await host.startHttp()
    const url = status.urls.find(value => new URL(value).hostname === '127.0.0.1')
    const { key, token } = await host.desktop.createMcpKey([scope])
    const client = new Client({ name: 'result-client', version: 'test' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token, Connection: 'close' } },
    }))
    async function call(name, args) {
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
    return { client, call, denied }
  }
  return { host, desktop, folder, launches, projectId, target, exact, canvas, connect, ...await connect() }
}

test('project keys discover result and pin tools and cannot cross grants or mix target IDs', async t => {
  const { host, desktop, projectId, client, connect, call, denied, target, exact } = await fixture(t)
  const { tools } = await client.listTools()
  for (const name of [get, open]) assert.ok(tools.find(tool => tool.name === name).inputSchema.properties.passage)
  const folder = join(host.root, 'other')
  mkdirSync(folder)
  const { project } = await desktop.openProject(folder)
  const other = await connect(project.id)
  const pin = { ...exact, ...draft, confirm: true }
  const { pins: [{ id, revision }] } = await call(create, pin)
  const change = { projectId, id, revision, confirm: true }
  const before = desktop.snapshot()
  for (const [name, args, readOnly = false] of [
    [get, target, true], [save, { ...exact, notes: [plain] }],
    [propose, { ...exact, instruction, selection: { kind: 'output' } }],
    [open, { ...exact, target: 'https://example.org/guide', confirm: true }],
    [preview, { ...exact, source: 'HTML 1' }, true], [list, { projectId }, true],
    [create, pin], [edit, { ...change, ...draft }], [retire, change],
  ]) {
    const tool = tools.find(item => item.name === name)
    assert.ok(tool, name)
    assert.equal(tool.annotations.readOnlyHint, readOnly, name)
    await other.denied(name, args, /unavailable/i)
    await denied(name, { ...args, connectionId: 'spoofed' })
    if (args.nodeId) await denied(name, { ...args, chatId: 'chat', turn: 1 })
  }
  await other.denied(get, { ...target, projectId: project.id })
  assert.deepEqual(desktop.snapshot(), before)
})

test('selected sources use exact passages and link destinations, with visible breaks preserved in notes and follow-ups', async t => {
  const { call, denied, desktop, projectId, target, exact, folder, canvas, launches } = await fixture(t)
  writeFileSync(join(folder, 'README'), 'Overview')
  writeFileSync(join(folder, 'review.ts'), 'Old\nNew')
  writeFileSync(join(folder, 'wrong.html'), 'Label')
  const view = await call(get, target)
  assert.ok(!view.sources.includes('README'))
  const formatted = (quote, text = quote) => {
    const start = view.rendered.indexOf(text)
    return { quote, start, end: start + text.length, plain: false }
  }
  const read = (passage) => call(get, { ...target, passage })
  const openSelected = (target, passage) => call(open, { ...exact, target, passage })
  for (const passage of [formatted('README'), { plain: true, quote: 'README', start: output.indexOf('README') }]) {
    assert.deepEqual((await read(passage)).sources, ['README'])
    const file = await desktop.openResultSource(projectId, 'README')
    assert.deepEqual((await openSelected('README', passage)).source, JSON.parse(JSON.stringify(file)))
    await denied(open, { ...exact, passage, target: 'https://example.org/guide', confirm: true })
    await denied(open, { ...exact, passage: { ...passage, quote: 'SECRET' }, target: 'SECRET' })
  }
  const label = formatted('wrong.html')
  assert.deepEqual((await read(label)).sources, ['review.ts#L2'])
  assert.deepEqual((await read(formatted('wrong.html (review.ts#L2) Guide'))).sources, ['review.ts#L2', 'https://example.org/guide'])
  assert.deepEqual((await openSelected('review.ts#L2', label)).source, await desktop.openResultSource(projectId, 'review.ts#L2'))
  await denied(open, { ...exact, target: 'wrong.html', passage: label })
  await denied(open, { ...exact, target: 'README' })
  assert.deepEqual(launches, [])
  const across = formatted('Review the footer.\n\nwrong.html', 'Review the footer.wrong.html')
  const line = formatted('README\nbefore editing.', 'READMEbefore editing.')
  assert.deepEqual((await read(formatted('READMEbefore'))).sources, [])
  const notes = [across, line].map(passage => ({ ...passage, note: 'Check spacing' }))
  await call(save, { ...exact, notes })
  assert.deepEqual(canvas().progress[0].resultNotes, notes)
  const follow = await call(propose, { ...exact, instruction, selection: { kind: 'passage', ...across } })
  assert.deepEqual(follow.canvas.graph.nodes[0].resultEvidence, { source: view.source, quote: across.quote })
  await denied(get, { ...target, passage: { ...across, quote: 'Review the foot\n\ner.wrong.html' } })
  await denied(propose, { ...exact, instruction, selection: { kind: 'passage', ...line, quote: 'README\nother' } })
})

test('result evidence and saved annotations belong to one node attempt even after retrying identical output', async t => {
  const { desktop, call, denied, canvas, target, folder, exact } = await fixture(t)
  const view = await call(get, target)
  assert.equal(view.source, 'Report · Pages')
  assert.equal(view.status, 'completed')
  assert.equal(view.output, canvas().progress[0].output)
  assert.equal(view.startedAt, canvas().progress[0].startedAt)
  assert.equal(view.endedAt, canvas().progress[0].endedAt)
  assert.ok(view.rendered.startsWith('Review the footer.'))
  assert.equal(view.attemptId, exact.attemptId)
  assert.deepEqual(view.additions, [addition])
  assert.deepEqual(view.editedPaths, [join(folder, 'review.ts')])
  assert.deepEqual(view.resultRevisions, canvas().progress[0].resultRevisions ?? [])
  assert.equal(view.resultEvidence, null)
  const failure = canvas().activity.find(entry => entry.status === 'failed')
  assert.ok(failure.endedAt >= failure.startedAt)
  const failed = { id: failure.id, text: 'Run npm test', attemptId: exact.attemptId,
    startedAt: failure.startedAt, endedAt: failure.endedAt }
  assert.deepEqual(view.failedChecks, [failed])
  assert.deepEqual(view.checks.find(item => item.id === failure.id), { ...failed, status: 'failed' })
  assert.ok(!JSON.stringify(view).includes('hidden-argument'))

  // Desktop selections include visible paragraph breaks excluded from the DOM range length.
  const across = { ...rendered, quote: 'Review the footer.\n\nwrong.html', end: 'Review the footer.wrong.html'.length }
  await desktop.saveResultNotes(target.canvasId, target.nodeId, output, [plain, across], exact.attemptId)
  assert.deepEqual((await call(get, target)).notes, [plain, across])
  const notes = [plain, rendered, { ...across, note: 'Edited' }]
  assert.deepEqual((await call(save, { ...exact, notes })).notes, notes)
  for (const invalid of [
    { ...plain, start: 0 }, { ...plain, note: ' ' }, { ...rendered, quote: 'Forged' }, { ...rendered, end: 3 },
  ]) await denied(save, { ...exact, notes: [invalid] })
  await denied(save, { ...target, output, notes })
  await denied(save, { ...exact, output: output + '!', notes })
  assert.deepEqual(canvas().progress[0].resultNotes, notes)
  await desktop.run(canvas().graph, target.canvasId, { retry: target.nodeId })
  const current = await call(get, target)
  assert.equal(current.output, output)
  assert.notEqual(current.attemptId, exact.attemptId)
  assert.ok(current.startedAt >= view.endedAt)
  assert.deepEqual(current.notes, [])
  assert.ok(current.failedChecks.every(item => item.id !== failure.id))
  await denied(get, { ...target, attemptId: exact.attemptId })
  await denied(save, { ...exact, notes })
  await denied(preview, { ...exact, source: 'HTML 1' })
  await denied(open, { ...exact, target: 'https://example.org/guide', confirm: true })
  await denied(create, { ...exact, ...draft, confirm: true })
  await denied(propose, { ...exact, instruction, selection: { kind: 'output' } })
  await denied(propose, { ...exact, attemptId: current.attemptId, instruction, selection: { kind: 'check', id: failure.id } })
  assert.deepEqual(await call(get, target), current)

  const { activity } = await call('graphit_get_activity', target)
  const historical = activity.find(item => item.id === failure.id)
  const selection = { kind: 'activity', id: historical.id }
  const latest = { ...exact, attemptId: current.attemptId, instruction }
  await denied(propose, { ...exact, instruction, selection })
  await denied(propose, { ...latest, selection: { kind: 'activity', id: 'invented' } })
  await denied(propose, { ...latest, selection: { kind: 'activity', id: activity.find(item => item.status === 'completed').id } })
  const proposal = await call(propose, { ...latest, selection })
  assert.deepEqual(proposal.canvas.graph.nodes[0].resultEvidence, { source: current.source, quote: historical.text, failed: true })

  await call('graphit_edit_node', { ...target, instruction: 'Review the footer again.' })
  const cleared = await call(get, target)
  assert.equal(cleared.status, null)
  assert.equal(cleared.startedAt, undefined)
  assert.equal(cleared.endedAt, undefined)
  assert.equal(cleared.output, '')
  assert.equal(cleared.attemptId, current.attemptId)
  assert.deepEqual(cleared.failedChecks, current.failedChecks)
  const remaining = { ...target, attemptId: cleared.attemptId, output: cleared.output }
  await denied(save, { ...remaining, notes: [] })
  await denied(propose, { ...remaining, instruction, selection: { kind: 'output' } })
  await denied(propose, { ...remaining, instruction, selection: { kind: 'check', id: failure.id } })
  const [check] = cleared.failedChecks
  const follow = await call(propose, { ...remaining, instruction, selection: { kind: 'check', id: check.id } })
  assert.deepEqual(follow.canvas.graph.nodes[0].resultEvidence, { source: current.source, quote: check.text, failed: true })
})

test('Quick Chat feedback stays with the selected turn and cannot create a result pin', async t => {
  const { desktop, projectId, call, denied, target } = await fixture(t)
  const chat = { projectId, chatId: 'desktop' }
  await desktop.openChat(chat.chatId, projectId)
  await desktop.sendChat(chat.chatId, projectId, 'First')
  await desktop.sendChat(chat.chatId, projectId, 'Second')
  const first = { ...chat, turn: 1 }, second = { ...chat, turn: 2 }
  const view = await call(get, first)
  const turns = () => desktop.snapshot().live.chats[0].turns
  assert.equal(view.source, 'Quick Chat · Turn 1')
  assert.equal(view.attemptId, turns()[0].usageAttempts.at(-1).attemptId)
  assert.equal(view.startedAt, turns()[0].startedAt)
  assert.equal(view.endedAt, turns()[0].endedAt)
  assert.equal(view.output, output)
  const exact = { ...first, output, attemptId: view.attemptId }
  await denied(get, { ...chat, turn: 0 })
  await denied(get, { ...chat, turn: 3 })
  await denied(save, { ...exact, turn: 2, notes: [plain] })
  await denied(create, { ...exact, ...draft, confirm: true })
  assert.deepEqual((await call(save, { ...exact, notes: [plain] })).notes, [plain])
  assert.deepEqual(turns()[0].resultNotes, [plain])
  const next = await call(get, second)
  assert.deepEqual(next.notes, [])
  const worker = turns()[1].activity.find(item => item.subagent?.lifecycle)
  assert.equal(worker.subagent.state, 'failed')
  assert.deepEqual(next.failedChecks.find(item => item.id === worker.id), {
    id: worker.id, text: worker.text, subagent: worker.subagent, attemptId: next.attemptId,
    startedAt: worker.startedAt, endedAt: worker.endedAt,
  })
  assert.deepEqual((await call(get, target)).notes, [])
  await desktop.saveChatResultNotes(chat.chatId, 1, output, [rendered])
  assert.deepEqual((await call(get, second)).notes, [rendered])
  const args = { ...exact, instruction, selection: { kind: 'annotation', annotation: plain } }
  await denied(propose, { ...args, selection: { kind: 'activity', id: view.failedChecks[0].id } })
  const { canvas } = await call(propose, args)
  assert.deepEqual(canvas.graph.nodes[0].resultEvidence, { source: view.source, quote: plain.quote, note: plain.note })
  assert.equal(canvas.pending, true)
  await call(save, { ...exact, notes: [] })
  assert.equal(turns()[0].resultNotes, undefined)
  assert.deepEqual(turns()[1].resultNotes, [rendered])
  await denied(propose, args)
  await assert.rejects(desktop.sendChat(chat.chatId, projectId, 'Fail'))
  const third = { ...chat, turn: 3 }
  const failed = await call(get, third)
  assert.equal(failed.status, 'error')
  assert.equal(failed.output, turns()[2].reply)
  const follow = await call(propose, {
    ...third, output: failed.output, attemptId: failed.attemptId, instruction, selection: { kind: 'output' },
  })
  assert.deepEqual(follow.canvas.graph.nodes[0].resultEvidence, {
    source: 'Quick Chat · Turn 3', quote: failed.output, failed: true,
  })
  await desktop.closeChat(chat.chatId)
  await denied(get, first)
  await denied(save, { ...exact, notes: [plain] })
})

test('follow-ups preserve selected evidence and review decisions separately from the original result', async t => {
  const { host, desktop, client, connect, call, denied, projectId, target, exact, canvas } = await fixture(t)
  const { source, failedChecks } = await call(get, target)
  const args = { ...exact, instruction, selection: { kind: 'annotation', annotation: plain } }
  await call(save, { ...exact, notes: [plain] })
  const before = desktop.snapshot()
  await denied(propose, { ...args, instruction: ' ' })
  await denied(propose, { ...args, resultEvidence: { source: 'Other', quote: 'Injected' } })
  await denied(propose, { ...args, selection: { kind: 'passage', plain: false, start: 0, end: 6, quote: 'Forged' } })
  await denied(propose, { ...args, selection: { kind: 'check', id: 'other' } })
  assert.deepEqual(desktop.snapshot(), before)
  const { canvas: proposal } = await call(propose, args)
  const { canvasId, graph: { nodes: [task] } } = proposal
  const ref = { projectId, canvasId }
  const node = { ...ref, nodeId: task.id }
  const evidence = { source, quote: plain.quote, note: plain.note }
  assert.equal(proposal.projectId, projectId)
  assert.notEqual(canvasId, target.canvasId)
  assert.equal(desktop.snapshot().activeId, before.activeId)
  assert.equal(task.instruction, instruction)
  assert.deepEqual(task.resultEvidence, evidence)
  assert.equal(task.pending, true)
  assert.equal(canvas(canvasId).run, undefined)
  assert.deepEqual((await call(get, node)).resultEvidence, evidence)
  await denied('graphit_start_run', { ...ref, requestId: 'unreviewed' }, /pending/i)
  const updated = { ...plain, note: 'Different note' }
  await call(save, { ...exact, notes: [updated] })
  await denied(propose, args)
  await client.close()
  host.restart()
  const reader = await connect()
  assert.deepEqual((await reader.call(get, target)).notes, [updated])
  assert.deepEqual(canvas(canvasId).graph.nodes[0], task)
  const rejected = await reader.call('graphit_review_canvas', { ...ref, decision: 'reject' })
  assert.equal(rejected.canvas.graph.nodes[0].rejected, true)
  assert.deepEqual(canvas(canvasId).graph.nodes[0].resultEvidence, evidence)
  await reader.client.close()
  host.restart()
  const reopened = await connect()
  assert.deepEqual(canvas(canvasId).graph, rejected.canvas.graph)
  const accepted = await reopened.call('graphit_review_canvas', { ...node, decision: 'accept' })
  const reviewed = accepted.canvas.graph.nodes[0]
  assert.equal(reviewed.pending, undefined)
  assert.equal(reviewed.rejected, undefined)
  assert.deepEqual(reviewed.resultEvidence, evidence)
  assert.equal(canvas(canvasId).run, undefined)
  for (const [selection, expected] of [
    [{ kind: 'output' }, { quote: output }],
    [{ kind: 'passage', quote: 'Review', start: 0, end: 6, plain: false }, { quote: 'Review' }],
    [{ kind: 'check', id: failedChecks[0].id }, { quote: failedChecks[0].text, failed: true }],
  ]) {
    const { canvas: next } = await reopened.call(propose, { ...exact, instruction, selection })
    assert.deepEqual(next.graph.nodes[0].resultEvidence, { source, ...expected })
    assert.equal(next.graph.nodes[0].pending, true)
  }
})

test('HTTP result checks match running and completed worker commands in desktop activity', async t => {
  const { desktop, projectId, call } = await fixture(t)
  const { chatId } = await call('graphit_open_chat', { projectId })
  const chat = { projectId, chatId }
  await call('graphit_send_chat', { ...chat, message: 'Worker checks' })
  const activity = () => desktop.snapshot().live.chats[0].turns[0].activity
  await t.waitFor(() => assert.ok(activity().some(item => item.text === 'Subagent Ada · Run npm run')), { timeout: 30_000 })
  const view = await call(get, { ...chat, turn: 1 })
  const workers = activity().filter(item => item.subagent && !item.subagent.lifecycle)
  assert.deepEqual(workers.map(item => item.status), ['completed', 'running'])
  assert.ok(activity().some(item => !item.subagent && item.text === workers[0].text))
  const parent = activity().find(item => item.status === 'failed')
  assert.deepEqual(view.checks, [parent, ...workers].map(({ kind, ...check }) => check))
  assert.deepEqual(view.failedChecks.map(item => item.id), [parent.id])
  assert.doesNotMatch(JSON.stringify(view), /hidden-argument/)
  await call('graphit_close_chat', chat)
})

test('a failed check is available during a live reply but unsettled output cannot be annotated', async t => {
  const { desktop, projectId, call, denied } = await fixture(t)
  const { chatId } = await call('graphit_open_chat', { projectId })
  const chat = { projectId, chatId }
  await call('graphit_send_chat', { ...chat, message: 'Hold' })
  await t.waitFor(() => {
    const turn = desktop.snapshot().live.chats[0].turns[0]
    assert.ok(turn.activity.some(entry => entry.status === 'failed'))
  }, { timeout: 30_000 })
  const target = { ...chat, turn: 1 }
  const view = await call(get, target)
  assert.equal(view.status, 'waiting')
  assert.equal(view.startedAt, desktop.snapshot().live.chats[0].turns[0].startedAt)
  assert.equal(view.endedAt, undefined)
  const exact = { ...target, attemptId: view.attemptId, output: view.output }
  const [failure] = view.failedChecks
  await denied(save, { ...exact, notes: [] })
  await denied(propose, { ...exact, instruction, selection: { kind: 'output' } })
  const { canvas } = await call(propose, { ...exact, instruction, selection: { kind: 'check', id: failure.id } })
  assert.deepEqual(canvas.graph.nodes[0].resultEvidence, { source: view.source, quote: failure.text, failed: true })
  await call('graphit_close_chat', chat)
})

test('only discovered sources and previews open, and changed snapshots reject new feedback', async t => {
  const { host, desktop, projectId, launches, call, denied, folder, target, exact } = await fixture(t)
  const html = '<h1>Welcome</h1>'
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg=='
  writeFileSync(join(host.root, 'outside.txt'), 'Outside project')
  writeFileSync(join(folder, 'review.ts'), 'Old\nNew')
  writeFileSync(join(folder, 'page.html'), html)
  writeFileSync(join(folder, 'wrong.html'), html)
  writeFileSync(join(folder, 'tile.png'), Buffer.from(png, 'base64'))
  writeFileSync(join(folder, 'fake.webp'), html)
  const { sources, previews } = await call(get, target)
  const web = 'https://example.org/guide'
  const local = 'review.ts#L2'
  assert.ok(sources.includes(web) && sources.includes(local) && !sources.includes('wrong.html'))
  assert.ok(sources.includes('report.ts') && !sources.includes('label.html'))
  assert.deepEqual(previews, ['page.html', 'tile.png', 'fake.webp', 'HTML 1'])
  const { source } = await call(open, { ...exact, target: local })
  assert.deepEqual(source, await desktop.openResultSource(projectId, local))
  assert.equal(source.line, 2)
  for (const target of ['wrong.html', '../outside.txt', 'https://example.org/elsewhere']) {
    await denied(open, { ...exact, target, confirm: true })
  }
  await denied(open, { ...exact, target: web })
  assert.deepEqual(launches, [])
  assert.equal((await call(open, { ...exact, target: web, confirm: true })).source, null)
  assert.deepEqual(launches, [web])

  const read = source => call(preview, { ...exact, source })
  const snapshot = await read('page.html')
  assert.deepEqual(snapshot.content, { kind: 'html', html })
  assert.deepEqual((await read('HTML 1')).content, { kind: 'html', html: '<button>OK</button>\n' })
  const tile = await read('tile.png')
  assert.deepEqual(tile.content, { kind: 'image', url: 'data:image/png;base64,' + png })
  for (const source of ['wrong.html', 'fake.webp', 'review.ts', 'HTML 2']) await denied(preview, { ...exact, source })
  const rect = { x: 0, y: 0, width: 1, height: 0.5 }, viewport = { width: 800, height: 600 }
  const feedback = {
    preview: snapshot.preview, target: { kind: 'element', selector: 'h1', rect, viewport }, note: 'Increase contrast',
  }
  await denied(save, { ...exact, notes: [{ ...feedback, preview: tile.preview }] })
  const region = { preview: tile.preview, target: { kind: 'region', rect, viewport }, note: 'Align this edge' }
  const notes = [feedback, region, plain]
  assert.deepEqual((await call(save, { ...exact, notes })).notes, notes)
  writeFileSync(join(folder, 'page.html'), '<h1>Changed</h1>')
  assert.notEqual((await read('page.html')).preview.revision, snapshot.preview.revision)
  await denied(save, { ...exact, notes: [{ ...feedback, note: 'New feedback on old content' }] })
  await denied(save, { ...exact, notes: [{ ...feedback, preview: { ...snapshot.preview, source: 'wrong.html' } }] })
  assert.deepEqual((await call(save, { ...exact, notes: [feedback] })).notes, [feedback])
  assert.deepEqual((await call(save, { ...exact, notes: [] })).notes, [])
})

test('pin changes require confirmation, preserve scope and origin and reject sensitive or stale edits', async t => {
  const { desktop, call, denied, projectId, target, exact } = await fixture(t)
  const args = { ...exact, ...draft }
  const pins = async () => (await call(list, { projectId })).pins
  await denied(create, args)
  await denied(create, { ...args, confirm: false })
  for (const text of [' ', 'password: test-only', 'example-value']) {
    await denied(create, { ...args, text, confirm: true })
  }
  assert.deepEqual(await pins(), [])
  const { pins: [pin] } = await call(create, { ...args, text: '  ' + draft.text + '\n', confirm: true })
  assert.equal(pin.text, draft.text)
  assert.deepEqual(await desktop.listPins(projectId), [pin])
  assert.deepEqual(pin.source, { canvasId: target.canvasId, nodeId: target.nodeId, attemptId: exact.attemptId })
  const { chatId } = await call('graphit_open_chat', { projectId })
  const chatPins = async () => (await call('graphit_get_chat', { projectId, chatId })).pins
  assert.deepEqual(await chatPins(), [{ ...pin, included: true }])
  const ref = { projectId, id: pin.id, revision: pin.revision }
  const change = { ...ref, kind: 'constraint', scope: 'node', text: 'Keep this heading.' }
  await denied(edit, change)
  await denied(edit, { ...change, text: 'token: secret-example', confirm: true })
  const { pins: [edited] } = await call(edit, { ...change, text: ' ' + change.text + '  ', confirm: true })
  assert.deepEqual(edited, { ...pin, kind: change.kind, scope: change.scope, text: change.text, revision: pin.revision + 1 })
  assert.deepEqual(await chatPins(), [])
  assert.deepEqual((await call('graphit_get_node_inputs', target)).pins, [{ ...edited, included: true }])
  await denied(edit, { ...change, confirm: true })
  await denied(retire, { ...ref, confirm: true })
  await desktop.changePin(projectId, pin.id, edited.revision, { ...draft, scope: 'canvas' })
  const [current] = await pins()
  assert.equal(current.scope, 'canvas')
  const remove = { ...ref, revision: current.revision }
  await denied(retire, remove)
  assert.deepEqual((await call(retire, { ...remove, confirm: true })).pins, [])
  assert.deepEqual(await pins(), await desktop.listPins(projectId))
  assert.deepEqual((await call('graphit_get_node_inputs', target)).pins, [])
  await denied(edit, { ...remove, ...draft, confirm: true })
})
