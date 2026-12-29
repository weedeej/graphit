// node --test tests/external-mcp-agent-access.test.mjs
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { expectedTools, isolatedHost } from './external-mcp-host.mjs'

// Simulate only Codex. Capture what Graphit sends and make calls through the
// actual app-server protocol, including names the agent was never offered.
async function appServer() {
  const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
  const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  const send = packet => console.log(JSON.stringify(packet))
  const { target, note, projectId, proposal, external, steerId, edits } = JSON.parse(readFileSync('plan', 'utf8'))
  const threadId = 'agent'
  let thread, turnId, turns = 0, calls = 0
  async function call(tool, args, extra) {
    const callId = String(++calls)
    send({ id: callId, method: 'item/tool/call',
      params: { threadId, turnId, callId, namespace: null, tool, arguments: args, ...extra } })
    return JSON.parse((await input.next()).value).result
  }
  const edit = args => call('graphit_edit_node', args)
  async function changeStructure({ canvasId, nodeId }, unlink = 'review', link = 'publish', remove = unlink) {
    return {
      graphit_add_node: await call('graphit_add_node', {
        canvasId, x: 1400, y: 0, title: 'Check', instruction: 'Check the summary.', port: { id: link, outgoing: true },
      }),
      graphit_move_nodes: await call('graphit_move_nodes', { canvasId, positions: [{ nodeId, x: 25, y: 50 }] }),
      graphit_connect_nodes: await call('graphit_connect_nodes', { canvasId, source: nodeId, target: link }),
      graphit_disconnect_nodes: await call('graphit_disconnect_nodes', { canvasId, source: nodeId, target: unlink }),
      graphit_remove_nodes: await call('graphit_remove_nodes', { canvasId, nodeIds: [remove] }),
    }
  }
  for await (const line of input) {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'thread/start') {
      thread = params
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/steer') {
      const message = params.input[0].text
      const peerEdit = await edit({ ...note, title: 'Peer edit' })
      appendFileSync('advice', JSON.stringify({ message, peerEdit }) + '\n')
      send({ id, result: { turnId } })
    } else if (method === 'turn/start') {
      turnId = String(++turns)
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      const node = params.outputSchema && JSON.parse(params.input[0].text).currentNode
      const role = node?.id ?? 'chat' + turns
      if (role === target?.nodeId) continue // Stay available for peer advice.
      const results = {}
      results.live = params.input.map(({ text }) => text.split('\n').at(-1))
        .filter(line => line.startsWith('{') && line.includes('"liveCanvasIds"')).map(line => JSON.parse(line))
      const read = (args, extra) => call('graphit_canvas_progress', args, extra)
      const steer = args => call('graphit_steer_node', { ...args, message: 'Review the draft and rename @Note.' })
      if (edits) {
        const text = params.input[0].text
        const [ref] = node ? JSON.parse(text).references : JSON.parse(text.split('\n').at(-1))
        const progress = await read({ canvasId: ref.id })
        const { nodeId } = JSON.parse(progress.contentItems[0].text).nodes.find(item => item.title === edits.original)
        const rename = { canvasId: ref.id, nodeId, title: edits.title }
        results.scoped = await edit({ ...rename, projectId })
        results.rename = await edit(rename)
        writeFileSync('ready', JSON.stringify(results))
        const steering = JSON.parse((await input.next()).value)
        const [plan] = JSON.parse(steering.params.input[0].text.split('\n').at(-1))
        const revise = { canvasId: plan.id, nodeId: plan.nodes[0].id, instruction: edits.instruction }
        results.unconfirmed = await edit(revise)
        results.unconfirmedStructure = await changeStructure(revise, plan.nodes[1].id, plan.nodes[2].id)
        send({ id: steering.id, result: { turnId } })
        results.revise = await edit(revise)
        results.pendingStructure = await changeStructure(revise, plan.nodes[1].id, plan.nodes[2].id)
        results.structure = await changeStructure({ canvasId: ref.id, nodeId: 'files' }, 'docs', nodeId, 'structure')
      }
      if (role === 'docs') results.peers = await call('graphit_parallel_tasks', {})
      if (!edits && (role === 'overview' || !node)) {
        // The detached mentions have no snapshots. On the next message, probe the old target again.
        const [canvasId, otherId] = role === 'chat2' ? [target.canvasId] : results.live[0].liveCanvasIds
        results.progress = await read({ canvasId })
        if (otherId) results.other = await read({ canvasId: otherId })
        const nodeId = results.progress.success
          ? JSON.parse(results.progress.contentItems[0].text).nodes[0].nodeId : target.nodeId
        results.advice = await steer({ canvasId, nodeId })
        results.snapshot = await read(note)
        results.snapshotAdvice = await steer(note)
        results.runningEdit = await edit({ canvasId, nodeId, title: 'Running edit' })
        results.snapshotEdit = await edit({ ...note, title: 'Snapshot edit' })
        results.runningStructure = await changeStructure({ canvasId, nodeId })
        results.snapshotStructure = await changeStructure(note)
      }
      if (!edits && (role === 'overview' || role === 'chat1')) {
        results.worker = await read(target, { threadId: 'worker' })
        results.stale = await read(target, { turnId: 'past' })
        results.namespaced = await read(target, { namespace: 'graphit' })
        results.ancestor = await call('graphit_ancestor_output', { nodeId: 'files' })
        results.decisions = await call('graphit_build_decisions', {})
        results.scoped = await call('graphit_propose_canvas', { ...proposal, projectId })
        results.proposal = await call('graphit_propose_canvas', proposal)
        const { canvasId } = JSON.parse(results.proposal.contentItems[0].text)
        results.pending = await read({ canvasId })
        const args = {
          graphit_get_canvas: { projectId, canvasId: note.canvasId },
          graphit_review_canvas: { projectId, canvasId, decision: 'accept' },
          graphit_steer: { projectId, ...target, steerId, message: 'Direct instruction' },
        }
        for (const tool of external) results[tool] = await call(tool, args[tool] ?? {})
      }
      writeFileSync(role + '.json', JSON.stringify({ thread, turn: params, results }))
      const text = node ? JSON.stringify({ status: 'completed', output: role, additions: [] }) : role
      const item = { id: 'reply', type: 'agentMessage', phase: 'final_answer', text }
      send({ method: 'item/completed', params: { threadId, turnId, item } })
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    } else send({ id, result: {} })
  }
}

function value(reply) {
  assert.equal(reply.success, true, JSON.stringify(reply))
  assert.equal(reply.contentItems[0].type, 'inputText')
  return JSON.parse(reply.contentItems[0].text)
}

function denied(reply, reason) {
  assert.equal(reply.success, false, JSON.stringify(reply))
  assert.match(reply.contentItems[0].text, reason)
}

const structureTools = [
  'graphit_add_node', 'graphit_move_nodes', 'graphit_remove_nodes', 'graphit_connect_nodes', 'graphit_disconnect_nodes',
]

function structureDenied(replies, reason) {
  for (const tool of structureTools) denied(replies[tool], reason)
}

function fixture(t) {
  const host = isolatedHost()
  const { desktop } = host
  const client = new Client({ name: 'agent-access', version: 'test' })
  const previous = process.env.GRAPHIT_CODEX
  t.after(async () => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
    await client.close()
    await host.close()
  })
  process.env.GRAPHIT_CODEX = process.execPath
  const { projects: [{ id: projectId, folder }], canvases: [example] } = desktop.snapshot()
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  async function connect() {
    const { urls } = await host.startHttp()
    const url = urls.find(url => new URL(url).hostname === '127.0.0.1')
    const { token } = await desktop.createMcpKey([projectId])
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }))
    return client
  }
  return { desktop, projectId, folder, example, connect }
}

const proposal = {
  title: 'Plan',
  nodes: [
    { id: 'plan', title: 'Plan', instruction: 'Plan.' },
    { id: 'review', title: 'Review', instruction: 'Review the plan.' },
    { id: 'publish', title: 'Publish', instruction: 'Publish the plan.' },
  ],
  edges: [{ source: 'plan', target: 'review' }, { source: 'review', target: 'publish' }],
}

test('external HTTP access leaves node and Quick Chat tools, context and steering unchanged', async t => {
  const { desktop, projectId, folder, example: { id, graph }, connect } = fixture(t)
  // Save the other Draft first so library order differs from mention order.
  const other = await desktop.newCanvas(projectId)
  other.graph.title = 'Draft'
  other.graph.nodes[0].instruction = 'Check the illustrations.'
  await desktop.save(other.graph, other.id)
  const draft = await desktop.newCanvas(projectId)
  draft.graph.title = 'Draft'
  draft.graph.nodes[0].instruction = 'Review the draft.'
  const target = { canvasId: draft.id, nodeId: draft.graph.startId }
  const memo = await desktop.newCanvas(projectId)
  memo.graph.nodes[0].instruction = 'Snapshot only.'
  const note = { canvasId: memo.id, nodeId: memo.graph.startId }
  // Both connection changes have valid endpoints and would succeed on an editable draft.
  for (const { graph } of [draft, memo]) {
    graph.nodes.push(...proposal.nodes.slice(1).map((node, i) => ({ ...node, x: 400 * (i + 1), y: 0 })))
    graph.edges.push({ source: graph.startId, target: 'review' }, { source: 'review', target: 'publish' })
  }
  const external = expectedTools.filter(name => !['graphit_propose_canvas', 'graphit_edit_node', ...structureTools].includes(name))
  const plan = { projectId, target, note, proposal, external }
  writeFileSync(join(folder, 'plan'), JSON.stringify(plan))
  assert.equal((await desktop.run(memo.graph, memo.id, 'run')).status, 'completed')
  const savedMemo = desktop.snapshot().canvases.find(doc => doc.id === memo.id)
  const pin = { kind: 'decision', scope: 'project', text: 'Keep the draft.' }
  await desktop.pinResult(projectId, { ...note, attemptId: savedMemo.usageAttempts[0].attemptId },
    savedMemo.progress[0].output, pin)
  const [{ id: pinId }] = await desktop.listPins(projectId)
  const running = desktop.run(draft.graph, draft.id, 'run')
  await t.waitFor(() => assert.ok(desktop.snapshot().live.steers.length))
  plan.steerId = desktop.snapshot().live.steers[0].steerId
  writeFileSync(join(folder, 'plan'), JSON.stringify(plan))

  const instruction = 'Review @Draft and @Note with @Draft and @Draft.'
  const mentions = [
    { id: draft.id, start: 7, end: 13 }, { id: memo.id, nodeId: note.nodeId, start: 18, end: 23 },
    { id: other.id, start: 29, end: 35 }, { id: draft.id, start: 40, end: 46 },
  ]
  const context = { detachedMentions: [{ id: other.id }, { id: draft.id }], references: [{ id: memo.id }] }
  const modelSettings = { model: 'selected', effort: 'high', serviceTier: 'fast' }
  const review = graph.nodes.find(node => node.id === 'overview')
  Object.assign(review, {
    instruction, mentions: { instruction: mentions }, modelSettings,
    context: { ...context, excludedParents: ['structure'] },
    needs: [{ kind: 'source', producerIds: ['docs'], reason: 'Read the documentation.' }],
  })
  const shared = [
    'graphit_canvas_progress', 'graphit_steer_node', 'graphit_edit_node', 'graphit_propose_canvas', 'graphit_request_user_input',
    ...structureTools,
  ]
  async function exercise() {
    assert.equal((await desktop.run(graph, id, 'run')).status, 'completed')
    await desktop.openChat('chat', projectId)
    assert.equal(await desktop.sendChat('chat', projectId, instruction, modelSettings, mentions, context), 'chat1')
    assert.equal(await desktop.sendChat('chat', projectId, '  Continue  ', undefined, [], { excludedPins: [pinId] }), 'chat2')
    await desktop.closeChat('chat')
    const read = role => JSON.parse(readFileSync(join(folder, role + '.json'), 'utf8'))
    const docs = read('docs'), node = read('overview'), chat = read('chat1'), next = read('chat2')
    assert.ok(docs.thread.dynamicTools.some(tool => tool.name === 'graphit_parallel_tasks'))
    assert.deepEqual(value(docs.results.peers).parallelTasks.map(peer => peer.id), ['structure'])
    const prompt = JSON.parse(node.turn.input[0].text)
    assert.deepEqual(prompt.currentNode, { id: review.id, title: review.title, instruction })
    assert.deepEqual(prompt.graphPosition, { startId: 'files', parents: ['docs', 'structure'], siblings: [], children: [] })
    assert.deepEqual(prompt.upstream.map(item => item.output), ['docs'])
    assert.equal(value(node.results.ancestor).output, 'files')
    assert.deepEqual(value(node.results.decisions).buildDecisions, prompt.buildDecisions)
    assert.deepEqual(node.turn.outputSchema.required, ['status', 'output', 'additions'])
    assert.match(node.turn.input[1].text, /Perform only currentNode/)
    assert.match(chat.turn.input[1].text, /In Quick Chat, follow the user/)
    assert.equal(chat.turn.outputSchema, undefined)
    assert.match(chat.turn.input[0].text, /Use these as context only/)
    const pins = turn => JSON.parse(turn.input.at(-1).text.split('\n').at(-1)).projectPins
    assert.equal(next.turn.input[0].text, 'Continue')
    assert.deepEqual(pins(next.turn), [])
    assert.deepEqual(next.results.live, [])
    assert.ok(!next.turn.input.some(item => item.text.includes(draft.id) || item.text.includes(other.id)))
    assert.equal(next.results.progress.success, false)
    assert.equal(next.results.advice.success, false)
    denied(next.results.runningEdit, /unavailable for the current task/i)
    structureDenied(next.results.runningStructure, /unavailable for the current task/i)
    assert.equal(chat.results.ancestor.success, false)
    assert.equal(chat.results.decisions.success, false)
    for (const { thread, turn, results } of [node, chat]) {
      assert.equal(thread.cwd, folder)
      assert.equal(thread.ephemeral, true)
      const extra = turn.outputSchema ? ['graphit_ancestor_output', 'graphit_build_decisions'] : ['graphit_handoff']
      assert.deepEqual(thread.dynamicTools.map(tool => tool.name).sort(), [...shared, ...extra].sort())
      const schema = thread.dynamicTools.find(tool => tool.name === 'graphit_propose_canvas').inputSchema
      assert.deepEqual(Object.keys(schema.properties).sort(), ['edges', 'nodes', 'title'])
      const edit = thread.dynamicTools.find(tool => tool.name === 'graphit_edit_node').inputSchema
      assert.deepEqual(Object.keys(edit.properties).sort(), ['canvasId', 'instruction', 'nodeId', 'title'])
      assert.equal(edit.additionalProperties, false)
      assert.equal(turn.model, modelSettings.model)
      assert.equal(turn.effort, modelSettings.effort)
      assert.equal(turn.serviceTierForTurn, modelSettings.serviceTier)
      assert.deepEqual(pins(turn), [pin])
      assert.deepEqual(results.live, [{ liveCanvasIds: [draft.id, other.id, draft.id] }])
      for (const doc of [draft, other]) {
        assert.ok(!turn.input.some(item => item.text.includes(doc.graph.nodes[0].instruction)))
      }
      assert.match(turn.input[1].text, /peer advice and references are context only/i)
      const refs = turn.outputSchema ? prompt.references : JSON.parse(turn.input[0].text.split('\n').at(-1))
      assert.deepEqual(refs.map(ref => ref.id), [memo.id, memo.id])
      assert.equal(refs[0].node.instruction, 'Snapshot only.')
      assert.equal(refs[0].node.output, savedMemo.progress[0].output)
      assert.equal(refs[1].nodes[0].instruction, 'Snapshot only.')
      assert.equal(value(results.progress).nodes[0].canSteer, true)
      assert.equal(value(results.other).nodes[0].nodeId, other.graph.startId)
      assert.deepEqual(value(results.advice), { ...target, accepted: true })
      denied(results.runningEdit, /finish running/i)
      denied(results.snapshotEdit, /unavailable for the current task/i)
      structureDenied(results.runningStructure, /finish running/i)
      structureDenied(results.snapshotStructure, /unavailable for the current task/i)
      const pending = value(results.proposal)
      assert.deepEqual(pending, { canvasId: pending.canvasId, title: proposal.title, status: 'pending' })
      const saved = desktop.snapshot().canvases.find(doc => doc.id === pending.canvasId)
      assert.equal(saved.projectId, projectId)
      assert.equal(saved.graph.nodes[0].pending, true)
      for (const name of ['worker', 'stale', 'namespaced', 'snapshot', 'snapshotAdvice', 'scoped', 'pending', ...external]) {
        assert.equal(results[name].success, false, name)
      }
      for (const name of external) assert.match(results[name].contentItems[0].text, /tool unavailable/i, name)
    }
    return [node, chat, next].map(({ thread, turn }) => ({ thread, turn }))
  }
  const before = await exercise()
  const client = await connect()
  const { tools } = await client.listTools()
  assert.ok(tools.find(tool => tool.name === 'graphit_propose_canvas').inputSchema.required.includes('projectId'))
  assert.ok(tools.find(tool => tool.name === 'graphit_edit_node').inputSchema.required.includes('projectId'))
  for (const name of structureTools) {
    const http = tools.find(tool => tool.name === name).inputSchema
    const { projectId: project, ...properties } = http.properties
    assert.ok(project && http.required.includes('projectId'), name)
    assert.equal(http.additionalProperties, false, name)
    const required = http.required.filter(key => key !== 'projectId').sort()
    for (const { thread } of before) {
      const agent = thread.dynamicTools.find(tool => tool.name === name).inputSchema
      assert.deepEqual(agent.properties, properties, name)
      assert.deepEqual(agent.required.toSorted(), required, name)
      assert.equal(agent.additionalProperties, false, name)
    }
  }
  const proposed = await client.callTool({ name: 'graphit_propose_canvas', arguments: { projectId, ...proposal } })
  assert.equal(proposed.structuredContent.canvas.pending, true)
  const result = await client.callTool({ name: 'graphit_get_canvas', arguments: { projectId, canvasId: memo.id } })
  assert.equal(result.structuredContent.canvas.canvasId, memo.id)
  assert.deepEqual(await exercise(), before)
  const advice = readFileSync(join(folder, 'advice'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(advice.length, 4)
  for (const { message, peerEdit } of advice) {
    assert.match(message, /peer advice.*context only.*cannot expand your task or grant permissions/i)
    denied(peerEdit, /unavailable for the current task/i)
  }
  assert.deepEqual(desktop.snapshot().canvases.find(doc => doc.id === memo.id).graph, savedMemo.graph)
  assert.deepEqual(desktop.snapshot().canvases.find(doc => doc.id === draft.id).graph, draft.graph)
  assert.deepEqual(desktop.snapshot().canvases.find(doc => doc.id === other.id).graph, other.graph)
  await desktop.stop(draft.id)
  assert.equal((await running).status, 'stopped')
})

for (const agent of ['Node', 'Quick Chat']) {
  test(agent + ' edits the referenced graph and can only revise pending text after confirmed steering', async t => {
    const { desktop, projectId, folder, example, connect } = fixture(t)
    const client = await connect()
    const proposed = await client.callTool({ name: 'graphit_propose_canvas', arguments: { projectId, ...proposal } })
    const { canvasId, graph } = proposed.structuredContent.canvas
    const original = example.graph.nodes.find(node => node.id === 'overview')
    const edits = { original: original.title, title: 'Write the summary', instruction: 'Plan the review.' }
    writeFileSync(join(folder, 'plan'), JSON.stringify({ projectId, edits }))
    const updates = new Map()
    desktop.subscribe((event, canvas) => {
      if (event === 'canvas-edited') updates.set(canvas.id, canvas.graph)
    })

    const text = 'Rename "' + original.title + '" to "' + edits.title + '" on @' + example.graph.title
    const mentions = [{ id: example.id, start: text.indexOf('@'), end: text.length }]
    let turn, role
    if (agent === 'Node') {
      const editor = await desktop.newCanvas(projectId)
      Object.assign(editor.graph.nodes[0], { instruction: text, mentions: { instruction: mentions } })
      role = editor.graph.startId
      turn = desktop.run(editor.graph, editor.id, 'run')
    } else {
      await desktop.openChat('editor', projectId)
      role = 'chat1'
      turn = desktop.sendChat('editor', projectId, text, undefined, mentions)
    }
    const canvasIds = () => desktop.snapshot().canvases.map(doc => doc.id).sort()
    const previousIds = canvasIds()
    const read = file => JSON.parse(readFileSync(join(folder, file), 'utf8'))
    await t.waitFor(() => read('ready'))
    const renamed = { ...original, title: edits.title }
    assert.deepEqual(updates.get(example.id), {
      ...example.graph, nodes: example.graph.nodes.map(item => item.id === renamed.id ? renamed : item),
    })
    const [{ steerId }] = desktop.snapshot().live.steers
    const guidance = 'Set the instruction to "' + edits.instruction + '" on @Plan'
    await desktop.steer(steerId, guidance, [{ id: canvasId, start: guidance.indexOf('@'), end: guidance.length }])
    if (agent === 'Node') assert.equal((await turn).status, 'completed')
    else {
      assert.equal(await turn, role)
      await desktop.closeChat('editor')
    }
    const { results } = read(role + '.json')
    assert.deepEqual(canvasIds(), previousIds)
    denied(results.scoped, /invalid.*arguments/i)
    denied(results.unconfirmed, /unavailable for the current task/i)
    structureDenied(results.unconfirmedStructure, /unavailable for the current task/i)
    structureDenied(results.pendingStructure, /review pending nodes/i)
    for (const tool of structureTools) assert.equal(value(results.structure[tool]).canvasId, example.id, tool)
    const { nodeId } = value(results.structure.graphit_add_node)
    const [files, docs] = example.graph.nodes
    const changed = {
      ...example.graph, startId: files.id,
      nodes: [{ ...files, x: 25, y: 50 }, docs, renamed,
        { id: nodeId, x: 1400, y: 0, title: 'Check', instruction: 'Check the summary.' }],
      edges: [
        { source: docs.id, target: renamed.id }, { source: renamed.id, target: nodeId },
        { source: files.id, target: renamed.id },
      ],
    }
    const revised = { ...graph.nodes[0], instruction: edits.instruction }
    assert.equal(revised.pending, true)
    for (const [id, expected, node, result] of [
      [example.id, changed, renamed, results.rename],
      [canvasId, { ...graph, nodes: [revised, ...graph.nodes.slice(1)] }, revised, results.revise],
    ]) {
      assert.deepEqual(value(result), { canvasId: id, nodeId: node.id, title: node.title, instruction: node.instruction })
      assert.deepEqual(updates.get(id), expected)
      assert.deepEqual(desktop.snapshot().canvases.find(doc => doc.id === id).graph, expected)
      const saved = await client.callTool({ name: 'graphit_get_canvas', arguments: { projectId, canvasId: id } })
      assert.deepEqual(saved.structuredContent.canvas.graph, expected)
      assert.equal(saved.structuredContent.canvas.pending, !!node.pending)
    }
  })
}
