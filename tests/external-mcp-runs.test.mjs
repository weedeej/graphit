// node --test tests/external-mcp-runs.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { isolatedHost } from './external-mcp-host.mjs'

const start = 'graphit_start_run', resume = 'graphit_resume_run'
const retry = 'graphit_retry_node', stop = 'graphit_stop_run'
const graph = {
  title: 'Publish', startId: 'draft',
  nodes: ['draft', 'check', 'publish'].map((id, x) => ({ id, title: id, instruction: id, x, y: 0 })),
  edges: [{ source: 'draft', target: 'check' }, { source: 'check', target: 'publish' }],
}

// Only replace the Codex executable. Hold the middle node for a desktop decision
// so a launch acknowledgement can be observed independently of its outcome.
function appServer() {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = 'thread', turnId = 'turn'
  const event = (method, data, id) => send({ method, id, params: { threadId, turnId, ...data } })
  function finish(output, status = 'completed') {
    const text = JSON.stringify({ status, output, additions: [] })
    event('item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text } })
    event('turn/completed', { turn: { id: turnId, status: 'completed' } })
  }
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params, result } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    if (id === 'question') return finish('Check result', result.answers.outcome.answers[0])
    if (method !== 'turn/start') return send({ id, result: {} })
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    const { currentNode, upstream } = JSON.parse(params.input[0].text)
    if (currentNode.id === 'check') {
      return event('item/tool/requestUserInput', { questions: [{ id: 'outcome', question: 'Outcome?' }] }, 'question')
    }
    finish(currentNode.title + ' ' + upstream.map(input => input.output).join(', '))
  })
}

async function fixture(t, headers = {}) {
  const host = isolatedHost()
  const { activeId, projects: [{ id: projectId, folder }] } = host.desktop.snapshot()
  const target = { projectId, canvasId: (await host.desktop.newCanvas(projectId)).id }
  await host.desktop.save(graph, target.canvasId)
  await host.desktop.setTabs([activeId], activeId)
  const previous = process.env.GRAPHIT_CODEX
  const clients = []
  t.after(async () => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
    for (const client of clients) await client.close()
    await host.close()
  })
  process.env.GRAPHIT_CODEX = process.execPath
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  async function connect(credentials) {
    const status = await host.startHttp()
    const url = status.urls.find(url => new URL(url).hostname === '127.0.0.1')
    const { key, token } = credentials ?? await host.desktop.createMcpKey([projectId])
    const client = new Client({ name: 'run-client', version: 'test' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { ...headers, Authorization: 'Bearer ' + token } },
    }))
    async function call(name, args) {
      const result = await client.callTool({ name, arguments: args })
      assert.ok(!result.isError, name + ' ' + JSON.stringify(result.content))
      assert.equal(result.structuredContent.connectionId, key.id)
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
      return result.structuredContent
    }
    async function denied(name, args, message) {
      const before = host.desktop.snapshot()
      const result = await client.callTool({ name, arguments: args })
      assert.equal(result.isError, true, name + ' ' + JSON.stringify(args))
      assert.equal(result.structuredContent, undefined)
      if (message) assert.match(result.content[0].text, message)
      assert.deepEqual(host.desktop.snapshot(), before)
    }
    return { client, call, denied, credentials: { key, token } }
  }
  const canvas = () => host.desktop.snapshot().canvases.find(doc => doc.id === target.canvasId)
  async function check(outcome) {
    const prompt = () => host.desktop.snapshot().live.prompts[0]
    await t.waitFor(() => assert.equal(prompt()?.nodeId, 'check'), { timeout: 30_000 })
    const { id, attemptId, canvasId } = prompt()
    assert.equal(canvasId, target.canvasId)
    if (outcome) await host.desktop.answerPrompt(id, attemptId, { action: 'send', values: { outcome } })
  }
  async function settled(status) {
    await t.waitFor(() => assert.deepEqual(host.desktop.snapshot().live.runs, []), { timeout: 30_000 })
    const doc = canvas()
    assert.equal(doc.run.status, status)
    return doc
  }
  return { host, target, connect, canvas, check, settled, ...await connect() }
}

test('project keys discover strict run tools and cannot override a target, graph or identity', async t => {
  const { host, client, target, denied } = await fixture(t)
  const { tools } = await client.listTools()
  const folder = join(host.root, 'other')
  mkdirSync(folder)
  const { project, canvas } = await host.desktop.openProject(folder)
  for (const [name, extra] of [
    [start, { requestId: 'start' }], [resume, { requestId: 'resume' }],
    [retry, { requestId: 'retry', nodeId: 'check' }], [stop, { runId: 'run', dispatchId: 'dispatch' }],
  ]) {
    const tool = tools.find(tool => tool.name === name)
    assert.equal(tool.annotations.readOnlyHint, false)
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.deepEqual(tool.inputSchema.required.toSorted(), Object.keys({ ...target, ...extra }).sort())
    await denied(name, { ...target, ...extra, connectionId: 'spoofed' })
    await denied(name, { ...target, ...extra, canvasId: canvas.id }, /unavailable/)
    await denied(name, { ...extra, projectId: project.id, canvasId: canvas.id }, /unavailable/)
  }
  await denied(start, { ...target, requestId: '  ' })
  await denied(start, { ...target, requestId: 'draft', graph })
  await denied(retry, { ...target, requestId: 'retry' })
  await denied(stop, { ...target, runId: 'run' })
})

test('HTTP and desktop check readiness and require review before launching saved work', async t => {
  const { host: { desktop }, target, call, denied } = await fixture(t)
  const { projectId } = target
  await denied(resume, { ...target, requestId: 'resume' }, /nothing to resume/i)
  await denied(retry, { ...target, requestId: 'retry', nodeId: 'check' }, /previous attempt/i)
  const blank = await desktop.newCanvas(projectId)
  await denied(start, { projectId, canvasId: blank.id, requestId: 'blank' }, /instructions/i)
  await assert.rejects(desktop.run(blank.graph, blank.id, 'run'), /instructions/i)
  const { canvas } = await call('graphit_propose_canvas', {
    projectId, title: 'Draft', nodes: [{ id: 'draft', title: 'Draft', instruction: 'Write.' }], edges: [],
  })
  const pending = { projectId, canvasId: canvas.canvasId, requestId: 'after-review' }
  await denied(start, pending, /pending/i)
  await assert.rejects(desktop.run(canvas.graph, canvas.canvasId, 'run'), /pending/i)
  await call('graphit_review_canvas', { projectId, canvasId: canvas.canvasId, decision: 'accept' })
  const launch = await call(start, pending)
  assert.equal(launch.replayed, false)
  await t.waitFor(() => {
    const doc = desktop.snapshot().canvases.find(doc => doc.id === canvas.canvasId)
    assert.equal(doc.run.dispatchId, launch.dispatchId)
    assert.equal(doc.run.status, 'completed')
  }, { timeout: 30_000 })
})

test('duplicate launches on a closed canvas replay across restarts and stale stops cannot cancel a new dispatch', async t => {
  // Use a fresh socket when the profile reopens on the same port.
  const { host, target, client, credentials, connect, call, denied, canvas, check, settled } =
    await fixture(t, { Connection: 'close' })
  const { activeId, tabs } = host.desktop.snapshot()
  const launch = { ...target, requestId: 'submit' }
  const results = await Promise.all([call(start, launch), call(start, launch)])
  await check()
  const { id: runId, dispatchId } = canvas().run
  const ids = { ...target, runId, dispatchId }
  const acknowledgement = { ...ids, acknowledged: true, connectionId: credentials.key.id }
  const replay = { ...acknowledgement, mode: 'run', replayed: true }
  assert.deepEqual(results.find(result => !result.replayed), { ...replay, replayed: false })
  assert.deepEqual(results.find(result => result.replayed), replay)
  const session = host.desktop.snapshot()
  assert.deepEqual(session.tabs, tabs)
  assert.equal(session.activeId, activeId)
  assert.deepEqual(session.live.runs, [{ canvasId: target.canvasId, dispatchId, stopping: false }])
  const other = await connect()
  await other.denied(start, launch, /already running/i)
  await denied(start, { ...target, requestId: 'another' }, /already running/i)
  await denied(resume, launch, /requestId/i)
  await denied(stop, { ...ids, runId: 'wrong' })
  await assert.rejects(host.desktop.run(graph, target.canvasId, 'run'), /already running/i)
  assert.deepEqual(await call(stop, ids), acknowledgement)
  const stopped = await settled('stopped')
  assert.deepEqual(stopped.progress.map(p => p.status), ['completed', 'stopped'])
  assert.deepEqual(await call(stop, ids), acknowledgement)

  await client.close()
  host.restart()
  const reopened = await connect(credentials)
  assert.deepEqual(await reopened.call(start, launch), replay)
  assert.equal(canvas().run.status, 'stopped')
  const next = await reopened.call(resume, { ...target, requestId: 'continue' })
  assert.equal(next.runId, runId)
  assert.notEqual(next.dispatchId, dispatchId)
  await check()
  assert.equal(canvas().run.dispatchId, next.dispatchId)
  assert.deepEqual(canvas().run.nodes[0].attemptIds, stopped.run.nodes[0].attemptIds)
  await reopened.denied(stop, ids)
  await host.desktop.stop(target.canvasId)
  await settled('stopped')

  const fresh = await reopened.call(start, { ...target, requestId: 'new-run' })
  assert.notEqual(fresh.runId, runId)
  assert.notEqual(fresh.dispatchId, dispatchId)
  await check()
  assert.deepEqual(await reopened.call(start, launch), replay)
  assert.equal(canvas().run.id, fresh.runId)
  await host.desktop.stop(target.canvasId)
  await settled('stopped')
})

test('failed work blocks children, Retry runs one node, then Resume matches a completed desktop run', async t => {
  const { host: { desktop }, target, call, denied, check, settled } = await fixture(t)
  const launched = await call(start, { ...target, requestId: 'submit' })
  await check('failed')
  const failed = await settled('failed')
  assert.equal(failed.run.id, launched.runId)
  assert.deepEqual(failed.progress.map(p => p.status), ['completed', 'failed'])
  await denied(retry, { ...target, nodeId: 'publish', requestId: 'blocked' }, /upstream/i)
  await denied(retry, { ...target, nodeId: 'missing', requestId: 'unknown' })

  const selected = { ...target, nodeId: 'check', requestId: 'fix' }
  const retried = await call(retry, selected)
  assert.deepEqual(retried.mode, { retry: selected.nodeId })
  assert.equal(retried.runId, launched.runId)
  assert.notEqual(retried.dispatchId, launched.dispatchId)
  await check('completed')
  const repaired = await settled('completed')
  assert.deepEqual(repaired.progress.map(p => p.nodeId), ['draft', 'check'])
  assert.deepEqual(repaired.run.nodes[0].attemptIds, failed.run.nodes[0].attemptIds)
  assert.deepEqual(await call(retry, selected), { ...retried, replayed: true })
  await denied(retry, { ...selected, nodeId: 'draft' }, /requestId/i)

  const continuation = { ...target, requestId: 'publish' }
  const resumed = await call(resume, continuation)
  assert.equal(resumed.mode, 'resume')
  assert.equal(resumed.runId, launched.runId)
  assert.notEqual(resumed.dispatchId, retried.dispatchId)
  const complete = await settled('completed')
  assert.deepEqual(complete.run.nodes[1].attemptIds, repaired.run.nodes[1].attemptIds)
  assert.deepEqual(complete.progress.map(p => p.nodeId), ['draft', 'check', 'publish'])
  assert.deepEqual(await call(resume, continuation), { ...resumed, replayed: true })
  await denied(resume, { ...target, requestId: 'again' }, /nothing to resume/i)

  const local = desktop.run(graph, target.canvasId, 'run')
  await check('completed')
  assert.equal((await local).status, 'completed')
  assert.deepEqual((await settled('completed')).progress, complete.progress)
})

test('a scoped external client can stop exactly the dispatch started by the desktop', async t => {
  const { host: { desktop }, target, call, check, canvas } = await fixture(t)
  const running = desktop.run(graph, target.canvasId, 'run')
  await check()
  const { id: runId, dispatchId } = canvas().run
  const response = await call(stop, { ...target, runId, dispatchId })
  assert.equal(response.acknowledged, true)
  const result = await running
  assert.equal(result.dispatchId, response.dispatchId)
  assert.equal(result.status, 'stopped')
})
