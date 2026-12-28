// node_modules/.bin/esbuild tests/codex-capabilities.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import { createChat } from '../src/codex'
import type { CodexAttempt } from '../src/codex-request'
import { LiveCanvases } from '../src/live-canvases'
import { PromptRegistry } from '../src/prompt-registry'
import { proposedGraph } from '../src/proposals'
import { runGraph, runTask } from '../src/runner'
import type { Graph, Progress, PromptRequest } from '../src/shared'

const graph: Graph = {
  title: 'Tools',
  nodes: [{ id: 'check', title: 'Check', instruction: 'Check access.', x: 0, y: 0 }],
  edges: [],
}
const threadId = 'root'
const workspace = process.cwd()
const config = {
  plugins: { helper: { enabled: true } }, mcp_servers: { docs: { enabled: true } },
  features: { browser_use: true, computer_use: true, hooks: true, image_generation: false },
  web_search: 'live', developer_instructions: 'Use the project documentation.',
}

// Simulate a configured provider that works without a ChatGPT account.
function appServer(t: TestContext, sandbox: object, requests: object[] | null = []) {
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  t.after(() => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })
  const overrides: unknown[] = []
  const tools = new Map<string, string>()
  const inputs: { threadId: string; expectedTurnId?: string; input: { text: string }[] }[] = []
  const responses: Record<string, unknown> = {}
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
  function finish() {
    const text = JSON.stringify({ status: 'completed', output: 'Checked', additions: [] })
    send({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text } } })
    send({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } })
  }
  t.mock.method(childProcess, 'spawn', (_exe: string, args: string[]) => {
    overrides.push(...args.filter(arg => /^(--enable|--disable|--config|-c)(=|$)/.test(arg)))
    stdin.on('data', chunk => {
      const { id, method, params, result, error } = JSON.parse(chunk.toString())
      if (id === undefined) return
      if (!method) {
        responses[id] = error ?? result
        if (requests && Object.keys(responses).length === requests.length) finish()
        return
      }
      if (method === 'thread/start') {
        for (const tool of params.dynamicTools ?? []) tools.set(tool.name, tool.description)
      }
      if (method === 'thread/start' || method === 'turn/start') {
        for (const key of ['sandbox', 'sandboxPolicy', 'permissions', 'approvalPolicy', 'approvalsReviewer',
          'disabledPluginIds', 'developerInstructions', 'baseInstructions', 'runtimeWorkspaceRoots', 'useSearchMcp',
          'model', 'modelProvider', 'effort', 'environments']) {
          if (params[key] != null) overrides.push({ [key]: params[key] })
        }
        if (params.config) overrides.push(...Object.entries(params.config))
      }
      if (method === 'turn/start' || method === 'turn/steer') inputs.push(params)
      const replies: Record<string, object> = {
        'account/read': { account: null },
        'config/read': { config },
        'thread/start': { thread: { id: threadId }, cwd: workspace, sandbox, approvalPolicy: 'on-request' },
        'turn/steer': { turnId: params.expectedTurnId },
      }
      send({ id, result: replies[method] ?? {} })
      if (method === 'turn/start' && requests) {
        if (requests.length) requests.forEach(send)
        else finish()
      }
    })
    return Object.assign(new EventEmitter(), {
      stdin, stdout, stderr: new PassThrough(), exitCode: null, kill: () => stdout.end(),
    })
  })
  return { send, finish, responses, overrides, inputs, tools }
}

for (const role of ['Quick Chat', 'reopened Quick Chat', 'node', 'resumed handoff']) {
  test(role + ' receives canvas planning guidance and can propose dependent work for review', async t => {
    const { send, finish, inputs, tools, responses } = appServer(t, {}, null)
    const request = 'Create a canvas to set up Next.js with a custom landing page hero.'
    const resume = role === 'resumed handoff'
    const instruction = resume ? 'Check the folder.\n' + request : request
    const node = { ...graph.nodes[0], instruction }
    let saved: Graph | undefined
    const canvases = new LiveCanvases(() => [], () => assert.fail(), (projectId, input) => {
      saved = proposedGraph(input)
      return { id: 'site', projectId, graph: saved, progress: [], activity: [] }
    })
    const respond = async () => assert.fail('Unexpected Codex request')
    const chat = role.endsWith('Quick Chat') && createChat(workspace, t.signal, respond, {
      history: () => role === 'reopened Quick Chat' ? [{ message: 'Inspect the folder.', reply: 'Empty.' }] : [],
    })
    if (chat) t.after(() => chat.close())
    const task = runTask({
      node, workspace, signal: t.signal, respond, prompt: chat ? request : JSON.stringify({ currentNode: node }),
      chat: chat ? () => chat : undefined, live: { call: canvases.forMentions('website', []) },
      resume: resume ? { summary: 'Empty folder.', steps: [
        { focus: 'Check the folder.', status: 'completed', output: 'Empty.' },
        { focus: request, status: 'stopped' },
      ] } : undefined,
    })
    await drain()
    const guidance = inputs[0].input.slice(1).map(item => item.text).join('\n')
    assert.match(guidance, /graphit_propose_canvas.*pending.*review/i)
    assert.match(guidance, /split distinct deliverables.*nodes/i)
    assert.match(guidance, /single focused task.*one node/i)
    assert.match(guidance, /prerequisites.*independent.*parallel.*join/i)
    assert.match(guidance, /graphit_canvas_progress.*graphit_steer_node.*canSteer=true/)
    if (resume) {
      assert.match(guidance, /only step\.focus/)
      assert.ok(!tools.has('graphit_handoff'))
    }
    const tool = 'graphit_propose_canvas'
    assert.match(tools.get(tool)!, /do not approve or execute/i)
    const turnId = 'plan'
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } })
    send({ id: 'plan', method: 'item/tool/call', params: {
      threadId, turnId, callId: 'plan', tool, arguments: {
        title: 'Landing page', nodes: [
          { id: 'app', title: 'Setup', instruction: 'Set up Next.js and report the home page path.' },
          { id: 'hero', title: 'Hero', instruction: 'Build and verify the custom hero on that home page.' },
        ],
        edges: [{ source: 'app', target: 'hero' }],
      },
    } })
    await drain()
    finish()
    assert.equal((await task).status, 'completed')
    assert.equal((responses.plan as { success: boolean }).success, true)
    assert.ok(saved && saved.nodes.every(node => node.pending))
    const [setup, hero] = saved.nodes
    assert.equal(saved.startId, setup.id)
    assert.deepEqual(saved.edges, [{ source: setup.id, target: hero.id }])
  })
}

for (const sandbox of [
  { type: 'dangerFullAccess' },
  { type: 'readOnly', networkAccess: false },
  { type: 'workspaceWrite', networkAccess: true, writableRoots: [workspace] },
]) {
  test('keeps provider settings with ' + sandbox.type, async t => {
    const { overrides } = appServer(t, sandbox)
    const events: Progress[] = []
    await runGraph(graph, workspace, event => events.push(event), new AbortController().signal,
      async () => assert.fail('Unexpected Codex request'))
    assert.deepEqual(overrides, [])
    assert.equal(events.at(-1)?.status, 'completed', events.at(-1)?.output)
  })
}

for (const hosted of [false, true]) {
  test(`native input works ${hosted ? 'with' : 'without'} the desktop input fallback`, async t => {
    const { send, finish, inputs, responses } = appServer(t, { type: 'readOnly' }, null)
    const answer = { answers: { question_0: { answers: ['Home'] } } }
    const prompts: unknown[] = []
    const task = runTask({
      node: graph.nodes[0], workspace, prompt: 'Review the page.', signal: t.signal,
      live: hosted ? { call: async () => assert.fail('Unexpected canvas call') } : undefined,
      respond: async (_method, params) => {
        prompts.push(params.itemId)
        return answer
      },
    })
    await drain()
    const turnId = 'review'
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } })
    send({ id: 'native', method: 'item/tool/requestUserInput', params: {
      threadId, turnId, itemId: 'native', questions: [{ id: 'question_0', question: 'Which page?' }],
    } })
    const tool = 'graphit_request_user_input'
    send({ id: 'fallback', method: 'item/tool/call', params: {
      threadId, turnId, callId: 'fallback', tool, arguments: { questions: [{ title: 'Which page?' }] },
    } })
    await drain()
    finish()
    assert.equal((await task).status, 'completed')
    assert.deepEqual(responses.native, answer)
    assert.deepEqual(prompts.sort(), hosted ? ['fallback', 'native'] : ['native'])
    assert.equal((responses.fallback as { success: boolean }).success, hosted)
    assert.equal(inputs[0].input.some(item => item.text.includes(tool)), hosted)
  })
}

test('returns user decisions for both worker and root requests without granting file access silently', async t => {
  const permissions = { fileSystem: { read: null, write: [workspace] }, network: { enabled: true } }
  const { responses } = appServer(t, { type: 'readOnly' }, [
    { id: 'files', method: 'item/permissions/requestApproval', params: { threadId, permissions } },
    { id: 'command', method: 'item/commandExecution/requestApproval', params: { threadId: 'worker', command: 'git status' } },
  ])
  const events: Progress[] = []
  await runGraph(graph, workspace, event => events.push(event), new AbortController().signal, async (method, params) => {
    if (method === 'item/permissions/requestApproval') {
      assert.deepEqual(params.permissions, permissions)
      return { permissions: {}, scope: 'turn' }
    }
    assert.equal(method, 'item/commandExecution/requestApproval')
    assert.equal(params.command, 'git status')
    return { decision: 'accept' }
  })
  assert.deepEqual(responses, { files: { permissions: {}, scope: 'turn' }, command: { decision: 'accept' } })
  assert.equal(events.at(-1)?.status, 'completed')
})

for (const stopped of [false, true]) {
  test(stopped ? 'Stop closes a pending request' : 'Codex can withdraw a pending request', async t => {
    const { send, finish, responses } = appServer(t, { type: 'readOnly' }, [
      { id: 'ask', method: 'item/tool/requestUserInput', params: { threadId, questions: [] } },
    ])
    const controller = new AbortController()
    const events: Progress[] = []
    let dismissed = false
    await runGraph(graph, workspace, event => events.push(event), controller.signal, async (_method, _params, signal) => {
      return new Promise(resolve => {
        signal.addEventListener('abort', () => {
          dismissed = true
          resolve({ answers: {} })
          if (!stopped) finish()
        }, { once: true })
        if (stopped) controller.abort()
        else send({ method: 'serverRequest/resolved', params: { threadId, requestId: 'ask' } })
      })
    })
    assert.ok(dismissed)
    assert.deepEqual(responses, {})
    assert.equal(events.at(-1)?.status, stopped ? 'stopped' : 'completed')
  })
}

test('a worker question on a resumed handoff belongs to the new step attempt', async t => {
  const { responses } = appServer(t, { type: 'readOnly' }, [
    { id: 'ask', method: 'item/tool/requestUserInput', params: { threadId: 'worker', turnId: 'worker-turn' } },
  ])
  const node = { ...graph.nodes[0], instruction: 'Check access. Check tools.' }
  const answer = { answers: { tools: { answers: ['Local'] } } }
  let scope: CodexAttempt | undefined
  const result = await runTask({
    node, workspace, prompt: node.instruction, signal: new AbortController().signal,
    resume: { summary: 'Access checked.', steps: [
      { focus: 'Check access.', status: 'completed', output: 'Read only' },
      { focus: 'Check tools.', status: 'stopped', attemptId: 'previous' },
    ] },
    respond: async (_method, _params, _signal, attempt) => {
      scope = attempt
      return answer
    },
  })
  assert.equal(result.status, 'completed', result.output)
  const attemptId = result.handoff?.steps[1].attemptId
  assert.ok(attemptId && attemptId !== 'previous')
  assert.deepEqual(scope, { nodeId: node.id, attemptId })
  assert.deepEqual(responses, { ask: answer })
})

test('Quick Chat retires questions with their root or worker turn and isolates later attempts', async t => {
  const { send, finish, responses } = appServer(t, { type: 'readOnly' }, null)
  const controller = new AbortController()
  t.after(() => controller.abort())
  const chat = createChat(workspace, controller.signal, async () => assert.fail('Missing per-message responder'))
  const seen: { prompt: string; signal: AbortSignal; item: unknown }[] = []
  const message = (prompt: string) => chat.send(prompt, {
    live: {
      respond: async (_method, params, signal) => {
        seen.push({ prompt, signal, item: params.itemId })
        return new Promise(resolve => signal.addEventListener('abort', () => resolve({ answers: {} }), { once: true }))
      },
    },
  })
  const start = (id: string) => send({ method: 'turn/started', params: { threadId, turn: { id } } })
  const ask = (id: string, turnId: string, thread = threadId) => send({
    id, method: 'item/tool/requestUserInput', params: { threadId: thread, turnId, itemId: id },
  })

  const first = message('First')
  await drain()
  start('first')
  ask('worker', 'child', 'worker')
  ask('root', 'first')
  send({ method: 'turn/completed', params: { threadId: 'worker', turn: { id: 'child', status: 'completed' } } })
  await drain()
  assert.deepEqual(seen.map(entry => entry.signal.aborted), [true, false])
  finish()
  await first
  assert.ok(seen[1].signal.aborted)
  ask('idle', 'first')
  await drain()

  const second = message('Second')
  await drain()
  ask('late', 'first')
  start('second')
  ask('wrong-turn', 'unknown')
  ask('late-worker', 'child', 'worker')
  ask('root', 'second')
  send({ method: 'serverRequest/resolved', params: { threadId, turnId: 'first', requestId: 'root' } })
  send({ id: 'root', method: 'item/tool/call', params: { threadId, turnId: 'first', tool: 'graphit_handoff' } })
  await drain()
  assert.deepEqual(seen.map(entry => entry.item), ['worker', 'root', 'root'])
  assert.equal(seen[2].signal.aborted, false)
  finish()
  await second
  assert.ok(seen[2].signal.aborted)
  assert.equal(responses.root, undefined)
  assert.equal(responses.worker, undefined)
  assert.deepEqual(seen.map(entry => entry.prompt), ['First', 'First', 'Second'])
})

for (const timing of ['during turn', 'after turn', 'stopped']) {
  test('Quick Chat keeps async input scoped to the original message (' + timing + ')', async t => {
    const { send, inputs } = appServer(t, { type: 'readOnly' }, null)
    const controller = new AbortController()
    t.after(() => controller.abort())
    let prompts: PromptRequest[] = []
    const registry = new PromptRegistry(current => { prompts = current })
    const respond = registry.responder({ chatId: 'chat' }, controller.signal)
    const progress: unknown[] = []
    const chat = createChat(workspace, controller.signal, async () => assert.fail('Missing message scope'),
      { onProgress: event => progress.push(event) })
    const reply = chat.send('Edit the draft.', { live: {
      respond: (method, params, signal) => respond(method, params, signal, { nodeId: 'chat', attemptId: 'editing' }),
    } })
    await drain()
    let turnId = 'original'
    const event = (method: string, data: object) => send({ method, params: { threadId, turnId, ...data } })
    const start = () => event('turn/started', { turn: { id: turnId } })
    const finish = () => event('turn/completed', { turn: { id: turnId, status: 'completed' } })
    const final = (text: string) => event('item/completed', {
      item: { type: 'agentMessage', phase: 'final_answer', id: 'final', text },
    })
    const item = { type: 'agentMessage', phase: 'final_answer', delivery: 'async', id: 'question',
      text: 'Which page?', questions: [{ title: 'Which page?', options: null }] }
    start()
    event('item/started', { item })
    event('item/completed', { item })
    event('item/completed', { item })
    final('Premature reply')
    if (timing !== 'during turn') finish()
    await drain()
    assert.deepEqual(prompts.map(request => request.attemptId), ['editing'])
    assert.deepEqual(progress, [])
    const { id, attemptId, prompt } = prompts[0]
    const answer = { action: 'send', values: { [prompt.fields![0].id]: 'Contact' } }
    if (timing === 'stopped') {
      controller.abort()
      await assert.rejects(reply, /aborted/)
      registry.answerQuestion(id, attemptId, answer)
      assert.deepEqual(prompts, [])
      assert.equal(inputs.length, 1)
      return
    }
    registry.answerQuestion(id, attemptId, answer)
    await drain()
    assert.equal(inputs.length, 2)
    assert.equal(inputs[1].threadId, threadId)
    assert.equal(inputs[1].expectedTurnId, timing === 'during turn' ? 'original' : undefined)
    assert.match(inputs[1].input[0].text, /Contact/)
    if (timing === 'after turn') {
      event('item/completed', { item })
      turnId = 'continuation'
      start()
    }
    final('Draft complete')
    event('item/completed', { item: { ...item, id: 'update', text: 'Progress', questions: null } })
    finish()
    assert.equal(await reply, 'Draft complete')
    assert.deepEqual(prompts, [])
    assert.doesNotMatch(JSON.stringify(progress), /Which page|Contact|Premature/)
  })
}
