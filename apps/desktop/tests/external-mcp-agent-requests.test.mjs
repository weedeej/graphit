// node --test tests/external-mcp-agent-requests.test.mjs
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { isolatedHost } from './external-mcp-host.mjs'

const split = {
  independent: true, summary: 'The reports are separate.',
  steps: ['Check page links.', 'Check invoice totals.'],
}
const permissions = { fileSystem: { write: ['private-reports'] }, network: { enabled: true } }

// Each fresh Codex process reuses the same request IDs and reports the answers it received.
async function appServer(split, permissions, target) {
  const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = require('node:crypto').randomUUID(), turnId = 'turn'
  const event = (method, data, id) => send({ id, method, params: { threadId, turnId, ...data } })
  async function request(id, method, data) {
    event(method, data, id)
    return JSON.parse((await input.next()).value).result
  }
  const call = (callId, tool, args) => request(callId, 'item/tool/call', { callId, tool, arguments: args })
  let thread
  for await (const line of input) {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'thread/start') {
      thread = params
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      const text = params.input[0].text
      const { currentNode, step, graphPosition, upstream } = params.outputSchema ? JSON.parse(text) : {}
      let output = 'Reports located.'
      if (currentNode?.id !== 'locate') {
        const grant = await request('approval', 'item/permissions/requestApproval', { permissions })
        const external = await call('external', 'graphit_get_live_turn', target)
        const invalid = await call('invalid', 'graphit_handoff', { ...split, steps: [split.steps[0], 'Publish.'] })
        const handoff = await call('split', 'graphit_handoff', split)
        const repeat = await call('repeat', 'graphit_handoff', split)
        output = JSON.stringify({
          threadId, cwd: thread.cwd, ephemeral: thread.ephemeral,
          policy: { threadApproval: thread.approvalPolicy, sandbox: thread.sandbox,
            turnApproval: params.approvalPolicy, sandboxPolicy: params.sandboxPolicy },
          fallbackGuidance: params.input.some(item => item.text.includes('graphit_request_user_input')),
          tools: thread.dynamicTools.map(tool => tool.name).sort(),
          instruction: currentNode?.instruction ?? text, step, graphPosition, upstream, grant,
          external: external.success, invalid: invalid.success, handoff: handoff.success, repeat: repeat.success,
        })
      }
      const reply = params.outputSchema ? JSON.stringify({ status: 'completed', output, additions: [] }) : output
      event('item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text: reply } })
      event('turn/completed', { turn: { id: turnId, status: 'completed' } })
    } else send({ id, result: {} })
  }
}

for (const connected of [false, true]) {
  test(`node and Quick Chat handoffs keep permissions local ${connected ? 'with' : 'without'} an HTTP client`, async t => {
    const host = isolatedHost()
    const { desktop } = host
    const { projects: [{ id: projectId, folder }] } = desktop.snapshot()
    const previous = process.env.GRAPHIT_CODEX
    let client
    t.after(async () => {
      if (previous === undefined) delete process.env.GRAPHIT_CODEX
      else process.env.GRAPHIT_CODEX = previous
      await client?.close()
      await host.close()
    })
    process.env.GRAPHIT_CODEX = process.execPath
    const { urls } = await host.startHttp()
    const url = urls.find(url => new URL(url).hostname === '127.0.0.1')
    assert.ok(url)
    if (connected) {
      const { token } = await desktop.createMcpKey([projectId])
      client = new Client({ name: 'handoff-client', version: 'test' })
      await client.connect(new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      }))
    }
    const { id: canvasId } = await desktop.newCanvas(projectId)
    const instruction = split.steps.join(' ')
    const graph = {
      title: 'Reports', startId: 'locate',
      nodes: [
        { id: 'locate', title: 'Locate', instruction: 'Find reports.', x: 0, y: 0 },
        { id: 'review', title: 'Review', instruction, x: 1, y: 0 },
      ],
      edges: [{ source: 'locate', target: 'review' }],
    }
    const chatId = 'chat'
    await desktop.openChat(chatId, projectId)
    for (const target of [{ projectId, canvasId, nodeId: 'review' }, { projectId, chatId }]) {
      const args = JSON.stringify([split, permissions, target])
      writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')(...' + args + ')')
      const running = target.chatId ? desktop.sendChat(chatId, projectId, instruction) : desktop.run(graph, canvasId, 'run')
      const attempts = new Set()
      for (const action of ['acceptForSession', 'accept', 'decline']) {
        const pending = () => desktop.snapshot().live.prompts[0]
        await t.waitFor(() => assert.ok(pending()), { timeout: 30_000 })
        const { id, attemptId, prompt, ...owner } = pending()
        assert.deepEqual(owner, target.chatId ? { chatId } : { canvasId, nodeId: target.nodeId })
        assert.equal(attempts.has(attemptId), false)
        assert.match(prompt.detail, /private-reports/)
        assert.deepEqual(prompt.actions.map(a => a.id), ['accept', 'acceptForSession', 'decline'])
        if (client) {
          const live = await client.callTool({ name: 'graphit_get_live_turn', arguments: target })
          assert.deepEqual(live.structuredContent.requests, [
            { id, attemptId, kind: 'approval', prompt: { title: prompt.title, actions: [] } },
          ])
          assert.equal(live.structuredContent.steerId, undefined)
          const denied = await client.callTool({ name: 'graphit_answer_question', arguments: {
            ...target, requestId: id, attemptId, action: 'send', values: { action: 'acceptForSession' },
          } })
          assert.equal(denied.isError, true)
        }
        for (const stale of attempts) await desktop.answerPrompt(id, stale, { action: 'acceptForSession', values: {} })
        assert.equal(pending().id, id)
        attempts.add(attemptId)
        await desktop.answerPrompt(id, attemptId, { action, values: {} })
      }
      const result = await running
      if (!target.chatId) assert.equal(result.status, 'completed')
      const doc = desktop.snapshot().canvases.find(canvas => canvas.id === canvasId)
      const output = target.chatId ? result : doc.progress.find(item => item.nodeId === target.nodeId).output
      const turns = output.split('\n\n').map(line => JSON.parse(line))
      assert.deepEqual(turns.map(turn => turn.grant), [
        { permissions, scope: 'session' }, { permissions, scope: 'turn' }, { permissions: {}, scope: 'turn' },
      ])
      assert.equal(new Set(turns.map(turn => turn.threadId)).size, turns.length)
      for (const [index, turn] of turns.entries()) {
        assert.equal(turn.cwd, folder)
        assert.equal(turn.ephemeral, true)
        assert.deepEqual(turn.policy, {})
        assert.equal(turn.fallbackGuidance, true)
        assert.equal(turn.instruction, instruction)
        assert.equal(turn.external, false)
        assert.equal(turn.invalid, false)
        assert.equal(turn.handoff, index === 0)
        assert.equal(turn.repeat, false)
        const tools = [
          'graphit_request_user_input', 'graphit_canvas_progress', 'graphit_edit_node',
          'graphit_steer_node', 'graphit_propose_canvas',
          'graphit_add_node', 'graphit_move_nodes', 'graphit_remove_nodes', 'graphit_connect_nodes', 'graphit_disconnect_nodes',
        ]
        if (!index) tools.push('graphit_handoff')
        else {
          if (!target.chatId) tools.push('graphit_ancestor_output')
          assert.deepEqual(turn.step, { focus: split.steps[index - 1], summary: split.summary })
          assert.equal(turn.upstream, undefined)
          assert.deepEqual(turn.graphPosition, target.chatId ? undefined : {
            startId: 'locate', parents: ['locate'], siblings: [], children: [],
          })
        }
        assert.deepEqual(turn.tools, tools.sort())
      }
    }
  })
}
