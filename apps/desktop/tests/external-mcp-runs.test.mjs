// node --test tests/external-mcp-runs.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { isolatedHost } from './external-mcp-host.mjs'

const start = 'graphit_start_run', resume = 'graphit_resume_run'
const preview = 'graphit_plan_run'
const retry = 'graphit_retry_node', stop = 'graphit_stop_run'
const get = 'graphit_get_run', activity = 'graphit_get_activity'
const wait = 'graphit_wait_run', follow = 'graphit_follow_run'
const dispatch = ({ projectId, canvasId, runId, dispatchId }) => ({ projectId, canvasId, runId, dispatchId })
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
  const reviewers = []
  const note = { id: 'comment', type: 'agentMessage', phase: 'commentary' }
  const command = { id: 'test', type: 'commandExecution', command: 'npm test -- private-argument' }
  function finish(output, status = 'completed') {
    for (const { worker, update } of reviewers) {
      event('item/completed', { ...worker, item: { ...note, text: update } })
      event('turn/completed', { ...worker, turn: { id: worker.turnId, status: 'completed' } })
    }
    if (reviewers.length) event('item/completed', { item: { ...command, status: 'completed' } })
    const text = JSON.stringify({ status, output, additions: [] })
    event('item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text } })
    event('turn/completed', { turn: { id: turnId, status: 'completed' } })
  }
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params, result } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({
      id, result: { thread: { id: threadId }, cwd: process.cwd(), modelProvider: 'openai', model: 'gpt-5.4-mini' },
    })
    if (id === 'question') return finish('Check result', result.answers.outcome.answers[0])
    if (method !== 'turn/start') return send({ id, result: {} })
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    const { currentNode, upstream } = JSON.parse(params.input[0].text)
    const total = { inputTokens: 12, cachedInputTokens: 2, outputTokens: 4 }
    event('thread/tokenUsage/updated', { tokenUsage: { total } })
    if (currentNode.id === 'draft') {
      const changes = [{ path: 'draft.md', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-Old\n+New\n' }]
      event('item/completed', { item: { id: 'patch', type: 'fileChange', status: 'completed', changes } })
    }
    if (currentNode.id === 'check') {
      if (currentNode.instruction === 'Delegate checks') {
        event('item/started', { item: { ...command, status: 'inProgress' } })
        for (const subject of ['layout', 'links']) {
          const worker = { threadId: subject, turnId: 'child' }
          const update = 'Checking ' + subject + '.'
          reviewers.push({ worker, update })
          event('thread/started', { thread: { id: subject, agentNickname: 'Ada', parentThreadId: threadId } })
          event('turn/started', { ...worker, turn: { id: worker.turnId, status: 'inProgress' } })
          event('item/completed', { ...worker, item: { type: 'reasoning', id: 'details', content: ['private reasoning'] } })
          event('item/started', { ...worker, item: { ...note, text: '' } })
          event('item/agentMessage/delta', { ...worker, itemId: note.id, delta: update })
        }
      }
      event('item/completed', { item: { id: 'note', type: 'agentMessage', phase: 'commentary', text: 'Checking draft' } })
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
  const { project } = await host.desktop.openProject(folder)
  const canvas = await host.desktop.newCanvas(project.id)
  const ids = { runId: 'run', dispatchId: 'dispatch' }
  for (const [name, extra, readOnly = false] of [
    [preview, {}, true],
    [start, { requestId: 'start' }], [resume, { requestId: 'resume' }],
    [retry, { requestId: 'retry', nodeId: 'check' }], [stop, ids],
    [get, {}, true], [activity, {}, true], [wait, ids, true], [follow, { ...ids, afterRevision: 0 }, true],
  ]) {
    const tool = tools.find(tool => tool.name === name)
    assert.equal(tool.annotations.readOnlyHint, readOnly)
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.deepEqual(tool.inputSchema.required.toSorted(), Object.keys({ ...target, ...extra }).sort())
    await denied(name, { ...target, ...extra, connectionId: 'spoofed' })
    await denied(name, { ...target, ...extra, canvasId: canvas.id }, /unavailable/)
    await denied(name, { ...extra, projectId: project.id, canvasId: canvas.id }, /unavailable/)
  }
  await denied(start, { ...target, requestId: '  ' })
  await denied(start, { ...target, requestId: 'draft', graph })
  await denied(preview, { ...target, nodeId: 'missing' })
  await denied(preview, { ...target, graph })
  await denied(retry, { ...target, requestId: 'retry' })
  await denied(stop, { ...target, runId: 'run' })
  await denied(get, target)
  await denied(activity, { ...target, nodeId: 'missing' })
  await denied(wait, { ...target, ...ids, timeoutMs: -1 })
  await denied(follow, { ...target, ...ids, afterRevision: 0.5 })
})

test('planning shows the saved Start, missing producers and blocked descendants before any work', async t => {
  const { host: { desktop }, target, call } = await fixture(t)
  const plan = structuredClone(graph)
  plan.startId = 'check'
  plan.nodes[1].needs = [{ kind: 'source', producerIds: ['draft'], reason: 'Review the draft' }]
  await desktop.save(plan, target.canvasId, undefined, { graph })
  const before = desktop.snapshot()
  const view = await call(preview, target)
  assert.equal(view.startId, 'check')
  assert.deepEqual(view.order, [])
  assert.deepEqual(view.blocked, [
    { nodeId: 'check', reason: 'missing-producer', blockedBy: ['draft'] },
    { nodeId: 'publish', reason: 'dependency', blockedBy: ['check'] },
  ])
  assert.equal(view.run.available, false)
  assert.match(view.run.reason, /producers/i)
  assert.deepEqual(desktop.snapshot(), before)
  await assert.rejects(desktop.run(plan, target.canvasId, 'run'), /producers/i)
})

test('HTTP and desktop check readiness and require review before launching saved work', async t => {
  const { host: { desktop }, target, call, denied } = await fixture(t)
  const { projectId } = target
  const before = desktop.snapshot()
  const view = await call(preview, { ...target, nodeId: 'check' })
  assert.equal(view.startId, graph.startId)
  assert.deepEqual(view.order, graph.nodes.map(node => node.id))
  assert.deepEqual(view.run, { available: true, scheduled: view.order, retained: [], cleared: [] })
  assert.equal(view.resume.available, false)
  assert.equal(view.retry.available, false)
  assert.deepEqual(desktop.snapshot(), before)
  await denied(resume, { ...target, requestId: 'resume' }, /nothing to resume/i)
  await denied(retry, { ...target, requestId: 'retry', nodeId: 'check' }, /previous attempt/i)
  const blank = await desktop.newCanvas(projectId)
  const empty = await call(preview, { projectId, canvasId: blank.id })
  assert.deepEqual(empty.missingInstructions, [blank.graph.startId])
  assert.equal(empty.run.available, false)
  await denied(start, { projectId, canvasId: blank.id, requestId: 'blank' }, /instructions/i)
  await assert.rejects(desktop.run(blank.graph, blank.id, 'run'), /instructions/i)
  const { canvas } = await call('graphit_propose_canvas', {
    projectId, title: 'Draft', nodes: [{ id: 'draft', title: 'Draft', instruction: 'Write.' }], edges: [],
  })
  const pending = { projectId, canvasId: canvas.canvasId, requestId: 'after-review' }
  assert.match((await call(preview, { projectId, canvasId: canvas.canvasId })).run.reason, /pending/i)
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

test('a saved automatic build failure retires without unblocking work behind a real failed parent', async t => {
  const { host, target, client, connect, credentials, check, canvas } = await fixture(t, { Connection: 'close' })
  const need = { kind: 'runtime', target: 'Private preview', producerIds: ['check'], reason: 'Review before release.' }
  const plan = structuredClone(graph)
  plan.nodes[2].needs = [need]
  const run = host.desktop.run(plan, target.canvasId, 'run', { graph })
  await check('failed')
  await run
  await client.close()
  host.shutdown()
  const path = join(host.userData, 'canvases', target.canvasId, 'canvas.json')
  const old = JSON.parse(readFileSync(path, 'utf8'))
  old.run.buildDecisions = [{ childId: 'publish', need, state: 'failed', reason: 'Could not start worker.' }]
  writeFileSync(path, JSON.stringify(old))
  host.restart()
  const { call } = await connect(credentials)
  const view = await call(get, target)
  assert.equal(view.status, 'failed')
  assert.deepEqual(view.failed.map(n => n.nodeId), ['check'])
  assert.deepEqual(view.blocked, [{ nodeId: 'publish', reason: 'dependency', blockedBy: ['check'] }])
  assert.equal(view.nodes.find(n => n.nodeId === 'publish').status, 'waiting')
  assert.deepEqual(view.buildDecisions, canvas().run.buildDecisions)
  assert.equal(view.buildDecisions[0].state, 'declared')
  assert.deepEqual(canvas().progress, old.progress)
  const started = await call(resume, { ...target, requestId: 'continue' })
  assert.equal(started.runId, old.run.id)
  await check('completed')
  const completed = await call(wait, dispatch(started))
  assert.equal(completed.status, 'completed')
  assert.deepEqual(completed.blocked, [])
  assert.deepEqual(completed.nodes[0].attemptIds, old.run.nodes[0].attemptIds)
})

test('failed work blocks children, Retry runs one node, then Resume matches a completed desktop run', async t => {
  const { host: { desktop }, target, call, denied, check, settled } = await fixture(t)
  const launched = await call(start, { ...target, requestId: 'submit' })
  await check('failed')
  const failed = await settled('failed')
  assert.equal(failed.run.id, launched.runId)
  assert.deepEqual(failed.progress.map(p => p.status), ['completed', 'failed'])
  const ids = dispatch(launched)
  const failure = await call(wait, ids)
  assert.equal(failure.status, 'failed')
  assert.equal(failure.terminal, true)
  assert.deepEqual(failure.failed.map(node => node.nodeId), ['check'])
  assert.ok(failure.blocked.some(node => node.nodeId === 'publish' && node.blockedBy.includes('check')))
  await denied(retry, { ...target, nodeId: 'publish', requestId: 'blocked' }, /upstream/i)
  await denied(retry, { ...target, nodeId: 'missing', requestId: 'unknown' })

  const selected = { ...target, nodeId: 'check', requestId: 'fix' }
  const repair = await call(preview, { ...target, nodeId: 'check' })
  assert.deepEqual(repair.retry, {
    nodeId: 'check', available: true, scheduled: ['check'], retained: ['draft'], cleared: ['check'],
  })
  const retried = await call(retry, selected)
  assert.deepEqual(retried.mode, { retry: selected.nodeId })
  assert.equal(retried.runId, launched.runId)
  assert.notEqual(retried.dispatchId, launched.dispatchId)
  await check()
  await denied(get, ids)
  await denied(wait, ids)
  await denied(follow, { ...ids, afterRevision: failure.revision })
  const current = await call(get, target)
  assert.deepEqual(dispatch(current), dispatch(retried))
  assert.equal(current.terminal, false)
  const [previous, active] = current.nodes.find(node => node.nodeId === 'check').attempts
  assert.deepEqual(previous, failure.nodes.find(node => node.nodeId === 'check').attempts[0])
  assert.notEqual(active.attemptId, previous.attemptId)
  assert.ok(active.startedAt >= previous.endedAt)
  assert.equal(active.endedAt, undefined)
  assert.ok(current.activity.some(event => event.nodeId === 'check'))
  assert.ok(current.activity.every(event => event.nodeId !== 'draft'))
  assert.ok((await call(activity, target)).activity.some(event => event.nodeId === 'draft'))
  await check('completed')
  const repaired = await settled('completed')
  assert.deepEqual(repaired.progress.map(p => p.nodeId), ['draft', 'check'])
  assert.deepEqual(repaired.run.nodes[0].attemptIds, failed.run.nodes[0].attemptIds)
  assert.deepEqual(await call(retry, selected), { ...retried, replayed: true })
  await denied(retry, { ...selected, nodeId: 'draft' }, /requestId/i)

  const continuation = { ...target, requestId: 'publish' }
  const next = await call(preview, target)
  assert.deepEqual(next.resume, { available: true, scheduled: ['publish'], retained: ['draft', 'check'], cleared: [] })
  const resumed = await call(resume, continuation)
  assert.equal(resumed.mode, 'resume')
  assert.equal(resumed.runId, launched.runId)
  assert.notEqual(resumed.dispatchId, retried.dispatchId)
  const complete = await settled('completed')
  const beforeRetry = await call(preview, { ...target, nodeId: 'check' })
  assert.deepEqual(beforeRetry.retry.cleared, ['check', 'publish'])
  assert.equal(beforeRetry.resume.available, false)
  assert.deepEqual(complete.run.nodes[1].attemptIds, repaired.run.nodes[1].attemptIds)
  assert.deepEqual(complete.progress.map(p => p.nodeId), ['draft', 'check', 'publish'])
  assert.deepEqual(await call(resume, continuation), { ...resumed, replayed: true })
  await denied(resume, { ...target, requestId: 'again' }, /nothing to resume/i)

  const local = desktop.run(graph, target.canvasId, 'run')
  await check('completed')
  assert.equal((await local).status, 'completed')
  const fresh = await settled('completed')
  const results = ({ startedAt, endedAt, ...result }) => {
    assert.ok(Number.isFinite(startedAt) && endedAt >= startedAt)
    return result
  }
  assert.deepEqual(fresh.progress.map(results), complete.progress.map(results))
  assert.ok(fresh.progress.every(event => event.startedAt >= complete.run.endedAt))
})

test('HTTP reads preserve timing and distinguish concurrent subagents across live and saved activity', async t => {
  const { host, target, call, client, connect, credentials, canvas, check } = await fixture(t, { Connection: 'close' })
  const plan = structuredClone(graph)
  plan.nodes[1].instruction = 'Delegate checks'
  const local = host.desktop.run(plan, target.canvasId, 'run', { graph })
  await check()
  const live = await call(get, target)
  const subject = { ...target, nodeId: 'check' }
  const node = view => view.nodes.find(item => item.nodeId === subject.nodeId)
  const rows = view => view.activity.filter(item => item.nodeId === subject.nodeId)
  const workers = view => rows(view).filter(item => item.subagent?.lifecycle)
  const tool = view => rows(view).find(item => item.text === 'Run npm test')
  const desktop = canvas()
  const attempt = node(live).attempts[0]
  assert.equal(live.startedAt, desktop.run.startedAt)
  assert.equal(node(live).startedAt, desktop.progress.find(item => item.nodeId === subject.nodeId).startedAt)
  assert.equal(attempt.startedAt, desktop.usageAttempts.find(item => item.attemptId === attempt.attemptId).startedAt)
  // The pending node and the completed edit without a start have no measured duration.
  assert.equal(live.nodes.find(item => item.nodeId === 'publish').startedAt, undefined)
  assert.equal(live.activity.find(item => item.editedPaths?.length).startedAt, undefined)
  assert.deepEqual(rows(live), JSON.parse(JSON.stringify(rows(desktop))))
  assert.deepEqual((await call(activity, subject)).activity, rows(live))
  assert.doesNotMatch(JSON.stringify(live), /private|gitEvidence/)
  assert.deepEqual(workers(live).map(item => item.subagent.name), ['Ada', 'Ada'])
  const identities = workers(live).map(item => item.subagent.id)
  assert.equal(new Set(identities).size, 2)
  for (const worker of workers(live)) {
    assert.equal(worker.attemptId, attempt.attemptId)
    assert.equal(worker.subagent.state, 'running')
    assert.equal(worker.subagent.streaming, true)
    assert.ok(rows(live).some(item => item.subagent?.id === worker.subagent.id && item.kind === 'commentary'))
  }
  for (const item of [live, node(live), attempt, ...workers(live), tool(live)]) {
    assert.ok(Number.isFinite(item.startedAt))
    assert.equal(item.endedAt, undefined)
  }
  await check('completed')
  await local
  const done = await call(follow, { ...dispatch(live), afterRevision: live.revision })
  assert.equal(done.endedAt, canvas().run.endedAt)
  assert.deepEqual(rows(done), JSON.parse(JSON.stringify(rows(canvas()))))
  assert.deepEqual(workers(done).map(item => item.subagent.id), identities)
  assert.ok(workers(done).every(item => item.subagent.state === 'completed' && !item.subagent.streaming))
  for (const item of [done, node(done), node(done).attempts[0], ...workers(done), tool(done)]) {
    assert.ok(item.endedAt >= item.startedAt)
  }
  await client.close()
  host.restart()
  const reader = await connect(credentials)
  const saved = await reader.call(get, dispatch(live))
  assert.equal(saved.endedAt, done.endedAt)
  assert.deepEqual(node(saved), node(done))
  assert.deepEqual((await reader.call(activity, subject)).activity, rows(done))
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

test('a reconnected HTTP client sees desktop progress, pending input, logs and costs through completion', async t => {
  const { host: { desktop }, target, call, denied, client, credentials, connect, check, canvas } = await fixture(t)
  const plan = structuredClone(graph)
  plan.nodes[1].needs = [{ kind: 'source', producerIds: ['draft'], reason: 'Review the draft' }]
  const local = desktop.run(plan, target.canvasId, 'run', { graph })
  await check()
  const { id: runId, dispatchId } = canvas().run
  const ids = { ...target, runId, dispatchId }
  const live = await call(get, target)
  const busy = await call(preview, { ...target, nodeId: 'draft' })
  for (const action of [busy.run, busy.resume, busy.retry]) {
    assert.equal(action.available, false)
    assert.match(action.reason, /already running/i)
  }
  assert.deepEqual(dispatch(live), ids)
  assert.deepEqual(await call(get, ids), live)
  assert.equal(live.terminal, false)
  assert.equal(live.status, 'running')
  assert.deepEqual(live.progress, { completed: 1, total: plan.nodes.length })
  assert.deepEqual(live.nodes.map(n => [n.nodeId, n.status]), canvas().run.nodes.map(n => [n.nodeId, n.status]))
  const { id, nodeId, attemptId } = desktop.snapshot().live.prompts[0]
  assert.deepEqual(live.requests, [{ id, nodeId, attemptId, kind: 'input' }])
  assert.ok(live.activeSteps.some(step => step.nodeId === nodeId && step.attemptId === attemptId))
  assert.equal(live.buildDecisions[0].state, 'satisfied')
  assert.deepEqual(live.buildDecisions, canvas().run.buildDecisions)
  const history = await call(activity, target)
  const log = await call(activity, { ...target, nodeId })
  const entries = canvas().activity.map(({ id, text, nodeId }) => ({ id, text, nodeId }))
  assert.deepEqual(history.activity.map(({ id, text, nodeId }) => ({ id, text, nodeId })), entries)
  assert.deepEqual(history.activity, live.activity)
  assert.deepEqual(log.activity, history.activity.filter(item => item.nodeId === nodeId))
  assert.ok(log.activity.some(item => item.text === 'Checking draft'))
  assert.deepEqual(log.editedPaths, [])
  assert.deepEqual(live.editedPaths, [join(desktop.snapshot().projects[0].folder, 'draft.md')])
  assert.ok(!JSON.stringify(live).includes('gitEvidence'))
  assert.equal(live.usage.totalTokens, canvas().usageAttempts.reduce((n, a) => n + a.inputTokens + a.outputTokens, 0))
  assert.ok(live.usage.estimatedUsd > 0)
  assert.deepEqual(log.usage, live.nodes.find(n => n.nodeId === nodeId).usage)

  const cursor = { ...ids, afterRevision: live.revision }
  await denied(get, { ...target, runId })
  await denied(get, { ...target, dispatchId })
  await denied(get, { ...ids, runId: 'foreign' })
  await denied(follow, { ...ids, afterRevision: live.revision + 1 })
  assert.deepEqual(await call(follow, { ...cursor, timeoutMs: 0 }), { ...live, events: [] })
  assert.equal((await call(wait, { ...ids, timeoutMs: 1 })).terminal, false)
  await client.close()
  const reader = await connect(credentials)
  const replay = await reader.call(follow, { ...ids, afterRevision: 0 })
  assert.equal(replay.revision, live.revision)
  for (const kind of ['progress', 'usage', 'activity', 'prompt', 'build-decisions']) {
    assert.ok(replay.events.some(event => event.kind === kind), kind)
  }
  const completion = reader.call(wait, ids)
  const update = reader.call(follow, cursor)
  await check('completed')
  const changed = await update
  assert.ok(changed.revision > live.revision)
  assert.ok(changed.events.length > 0 && changed.events.every(e => e.revision > live.revision))
  const finished = await completion
  assert.equal(finished.terminal, true)
  assert.equal(finished.status, (await local).status)
  assert.equal(finished.progress.completed, plan.nodes.length)
  assert.deepEqual(finished.requests, [])
  assert.deepEqual(finished.activeSteps, [])
  const catchUp = await reader.call(follow, cursor)
  assert.ok(catchUp.events.some(e => e.kind === 'run-ended' && e.status === 'completed'))
  assert.equal(catchUp.revision, finished.revision)
  assert.deepEqual((await reader.call(follow, { ...ids, afterRevision: finished.revision })).events, [])
})

test('a follower reconnecting after a desktop restart sees the interrupted dispatch', async t => {
  const { host, client, credentials, connect, target, call, check } = await fixture(t, { Connection: 'close' })
  const ids = dispatch(await call(start, { ...target, requestId: 'launch' }))
  await check()
  const live = await call(get, ids)
  await client.close()
  host.restart()
  const reader = await connect(credentials)
  const restored = await reader.call(follow, { ...ids, afterRevision: live.revision })
  assert.deepEqual(dispatch(restored), ids)
  assert.equal(restored.terminal, true)
  assert.equal(restored.status, 'interrupted')
  assert.deepEqual(restored.requests, [])
  assert.deepEqual(restored.activeSteps, [])
  assert.equal((await reader.call(wait, ids)).status, 'interrupted')
})

test('revocation, disconnection and scope changes end only the reader’s access to the run', async t => {
  const { host, target, call, check } = await fixture(t)
  const ids = dispatch(await call(start, { ...target, requestId: 'launch' }))
  await check()
  const live = await call(get, ids)
  // Synchronize with the public project authorization check, independent of HTTP timing.
  async function pending(connectionId, name, args) {
    const ready = Promise.withResolvers()
    const revoked = new AbortController()
    let allowed = true
    const server = host.server({
      connectionId, revoked: revoked.signal,
      authorize({ tool, projectId }) {
        if (!allowed || tool !== name) return false
        if (projectId === target.projectId) ready.resolve()
        return projectId === undefined || projectId === target.projectId
      },
    })
    const client = new Client({ name: 'observer', version: 'test' })
    t.after(() => client.close())
    const [local, remote] = InMemoryTransport.createLinkedPair()
    await server.connect(local)
    await client.connect(remote)
    const result = client.callTool({ name, arguments: args })
    await ready.promise
    return { client, revoked, result, deny: () => { allowed = false } }
  }
  const cursor = { ...ids, afterRevision: live.revision }
  const revoked = await pending('revoked', follow, cursor)
  revoked.revoked.abort()
  assert.equal((await revoked.result).isError, true)
  const disconnected = await pending('disconnected', wait, ids)
  const closed = assert.rejects(disconnected.result, /closed/i)
  await disconnected.client.close()
  await closed
  const restricted = await pending('restricted', wait, ids)
  restricted.deny()
  assert.deepEqual(await call(get, ids), live)
  const waiting = call(wait, ids)
  await host.desktop.stop(target.canvasId)
  const denied = await restricted.result
  assert.equal(denied.isError, true)
  assert.equal(denied.structuredContent, undefined)
  const stopped = await waiting
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.terminal, true)
  assert.deepEqual(stopped.requests, [])
})
