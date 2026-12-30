// node --test tests/external-mcp-inputs.test.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { isolatedHost } from './external-mcp-host.mjs'

const read = 'graphit_get_node_inputs', write = 'graphit_set_node_inputs'
const source = { kind: 'source', producerIds: ['docs'], reason: 'Review the guide.' }
const runtime = {
  kind: 'runtime', target: 'graphit_canvas_progress', producerIds: ['docs', 'structure'], reason: 'Check progress.',
}
const artifact = { kind: 'artifact', target: 'guide.zip', producerIds: ['structure'], reason: 'Inspect the archive.' }
const evidence = { source: 'Review', quote: 'Check the links.', note: 'Follow up on broken URLs.' }

async function fixture(t) {
  const host = isolatedHost()
  const client = new Client({ name: 'node-inputs', version: 'test' })
  t.after(async () => {
    await client.close()
    await host.close()
  })
  const { desktop } = host
  const { projects: [{ id: projectId, folder }], canvases: [{ id: canvasId, graph }] } = desktop.snapshot()
  const target = { projectId, canvasId, nodeId: 'overview' }
  const status = await host.startHttp()
  const url = status.urls.find(value => new URL(value).hostname === '127.0.0.1')
  const { key, token } = await desktop.createMcpKey([projectId])
  await client.connect(new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }))
  const { tools } = await client.listTools()
  for (const name of [read, write, 'graphit_start_run', 'graphit_wait_run']) {
    const tool = tools.find(tool => tool.name === name)
    assert.ok(tool, name + ' must be discoverable with project access')
    assert.equal(tool.inputSchema.additionalProperties, false)
  }
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args })
    assert.ok(!result.isError, name + ' ' + JSON.stringify(result.content))
    assert.equal(result.structuredContent.connectionId, key.id)
    return result.structuredContent
  }
  const get = () => call(read, target)
  async function set(patch) {
    const updated = await call(write, { ...target, ...patch })
    assert.deepEqual(await get(), updated)
    return updated
  }
  async function denied(name, args) {
    const before = desktop.snapshot()
    const result = await client.callTool({ name, arguments: args })
    assert.equal(result.isError, true, name + ' ' + JSON.stringify(args))
    assert.equal(result.structuredContent, undefined)
    assert.deepEqual(desktop.snapshot(), before)
  }
  const canvas = () => host.desktop.snapshot().canvases.find(doc => doc.id === canvasId)
  return { host, desktop, folder, graph, target, get, set, call, denied, canvas }
}

test('HTTP inputs round-trip desktop selections, replace individual lists and restore defaults on a closed canvas', async t => {
  const { host, desktop, graph, target, get, set, denied, canvas } = await fixture(t)
  const { projectId, canvasId, nodeId } = target
  const original = graph.nodes.find(node => node.id === nodeId)
  original.resultEvidence = evidence
  await desktop.save(graph, canvasId)
  const notes = await desktop.newCanvas(projectId)
  await desktop.setTabs([notes.id], notes.id)
  const before = await get()
  assert.deepEqual(before, {
    connectionId: before.connectionId, ...target, title: original.title, instruction: original.instruction,
    context: {}, mentions: {}, needs: [], pins: [], resultEvidence: evidence,
    producerIds: ['docs', 'structure'],
    outputs: [
      { nodeId: 'files', direct: false, included: false },
      { nodeId: 'docs', direct: true, included: true },
      { nodeId: 'structure', direct: true, included: true },
    ],
  })
  const whole = { id: notes.id }, task = { id: notes.id, nodeId: notes.graph.startId }
  const patch = {
    title: '@Notes', instruction: 'Read @Draft.',
    mentions: {
      title: [{ ...whole, start: 0, end: 6 }],
      instruction: [{ ...task, start: 5, end: 11 }],
    },
    context: {
      references: [{ id: canvasId, nodeId: 'docs' }], detachedMentions: [whole],
      excludedParents: ['structure'], includedAncestors: ['files'], excludeEvidence: true,
    },
    needs: [source, artifact, runtime],
  }
  const selected = await set(patch)
  assert.deepEqual(selected, { ...before, ...patch, outputs: [
    { nodeId: 'files', direct: false, included: true },
    { nodeId: 'docs', direct: true, included: true },
    { nodeId: 'structure', direct: true, included: false },
  ] })
  assert.deepEqual(canvas().graph, { ...graph, nodes: graph.nodes.map(node => node === original ? { ...node, ...patch } : node) })
  await denied('graphit_disconnect_nodes', { projectId, canvasId, source: 'structure', target: nodeId })
  await denied('graphit_remove_nodes', { projectId, canvasId, nodeIds: ['docs'] })

  const reconnected = await set({ context: { references: [], detachedMentions: [], excludeEvidence: false } })
  assert.deepEqual(reconnected, { ...selected, context: { excludedParents: ['structure'], includedAncestors: ['files'] } })
  const shifted = await set({ instruction: 'Please read @Draft.' })
  assert.deepEqual(shifted.mentions, { ...patch.mentions, instruction: [{ ...task, start: 12, end: 18 }] })
  const reset = await set({
    title: original.title, instruction: original.instruction, mentions: { title: [], instruction: [] },
    context: null, needs: [],
  })
  assert.deepEqual(reset, before)
  assert.deepEqual(desktop.snapshot().tabs, [notes.id])
  host.restart()
  assert.deepEqual(canvas().graph, graph)
})

test('detaching a mention removes its matching link and preserves the text for reconnection', async t => {
  const { target, set, denied } = await fixture(t)
  const reference = { id: target.canvasId, nodeId: 'docs' }
  const other = { id: target.canvasId, nodeId: 'files' }
  await set({ context: { references: [reference, other] } })
  const mentions = { title: [{ ...reference, start: 0, end: 5 }] }
  await set({ title: '@Docs', mentions })
  await denied(write, { ...target, context: { references: [reference], detachedMentions: [reference] } })
  const detached = await set({ context: { detachedMentions: [reference] } })
  assert.deepEqual(detached.context, { references: [other], detachedMentions: [reference] })
  assert.deepEqual(detached.mentions, mentions)
  const restored = await set({ context: { detachedMentions: [] } })
  assert.deepEqual(restored.context, { references: [other] })
  assert.deepEqual(restored.mentions, mentions)
  assert.equal(restored.title, '@Docs')
})

test('HTTP inputs reject foreign, unavailable and malformed selections without partially editing the task', async t => {
  const { host, desktop, target, denied } = await fixture(t)
  const { projectId, canvasId } = target
  const folder = join(host.root, 'other')
  mkdirSync(folder)
  const { project } = await desktop.openProject(folder)
  const other = await desktop.newCanvas(project.id)
  for (const id of [other.projectId, projectId]) {
    const foreign = { projectId: id, canvasId: other.id, nodeId: other.graph.startId }
    await denied(read, foreign)
    await denied(write, { ...foreign, instruction: 'Cross-project edit' })
  }
  await desktop.proposeFollowUp(projectId, 'Check the links.', evidence)
  const pending = desktop.snapshot().canvases.at(-1)
  await denied(write, { projectId, canvasId: pending.id, nodeId: pending.graph.startId, context: { excludeEvidence: true } })
  await denied(read, { ...target, nodeId: 'missing' })
  for (const patch of [
    { nodeId: 'missing' }, { resultEvidence: evidence },
    { context: { references: [{ id: other.id }] } },
    { context: { references: [{ id: canvasId, nodeId: 'missing' }] } },
    { context: { references: [{ id: canvasId, nodeId: target.nodeId }] } },
    { context: { references: [{ id: canvasId, output: 'Injected content' }] } },
    { context: { detachedMentions: [{ id: canvasId }] } },
    { context: { excludedParents: ['files'] } }, { context: { includedAncestors: ['docs'] } },
    { context: { excludedPins: ['missing'] } },
    { mentions: { title: [{ id: other.id, start: 0, end: 5 }] } },
    { mentions: { title: [{ id: canvasId, start: 1, end: 5 }] } },
    { needs: [{ ...source, producerIds: ['files'] }] },
    { needs: [{ ...source, producerIds: ['docs', 'docs'] }] },
    { needs: [{ ...source, target: 'guide' }] },
    { needs: [{ ...runtime, target: '' }] },
    { needs: [{ ...artifact, reason: ' ' }] },
    { needs: [{ ...runtime, allowRestart: true }] },
  ]) await denied(write, { ...target, title: '@Plan', ...patch })
})

// Replace the Codex executable only. The final worker echoes the input it received.
function appServer() {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = 'thread', turnId = 'turn'
  const event = (method, data, id) => send({ method, id, params: { threadId, turnId, ...data } })
  let tools
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') {
      tools = params.dynamicTools.map(tool => tool.name)
      return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    }
    if (method !== 'turn/start') return send({ id, result: {} })
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    const input = params.input.map(item => item.text)
    const { currentNode } = JSON.parse(input[0])
    if (currentNode.title === 'Hold') {
      return event('item/tool/requestUserInput', { questions: [{ id: 'check', question: 'Continue?' }] }, 'question')
    }
    const output = currentNode.id === 'overview' ? JSON.stringify({ tools, input }) : 'Result of ' + currentNode.id
    const additions = currentNode.title === 'Report' ? [{ title: 'Summary', description: 'Notes included.' }] : []
    const text = JSON.stringify({ status: 'completed', output, additions })
    event('item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text } })
    event('turn/completed', { turn: { id: turnId, status: 'completed' } })
  })
}

function simulateCodex(t, folder) {
  const previous = process.env.GRAPHIT_CODEX
  t.after(() => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })
  process.env.GRAPHIT_CODEX = process.execPath
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
}

test('HTTP inputs remain readable but locked while the desktop is running the graph', async t => {
  const { desktop, folder, graph, target, get, denied } = await fixture(t)
  simulateCodex(t, folder)
  graph.nodes[0].title = 'Hold'
  const before = await get()
  const request = desktop.run(graph, target.canvasId, 'run')
  try {
    await t.waitFor(() => assert.equal(desktop.snapshot().live.prompts[0]?.canvasId, target.canvasId), { timeout: 30_000 })
    assert.deepEqual(await get(), before)
    await denied(write, { ...target, needs: [source] })
  } finally {
    await desktop.stop(target.canvasId)
    await request
  }
})

test('graph history locks during a run and undoing a reported addition preserves the completed work', async t => {
  const { desktop, folder, target: { projectId, canvasId }, call, denied, canvas } = await fixture(t)
  simulateCodex(t, folder)
  const target = { projectId, canvasId }
  const node = { ...target, nodeId: 'files' }
  await call('graphit_edit_node', { ...node, title: 'Hold' })
  await call('graphit_rename_canvas', { ...target, title: 'Later' })
  await call('graphit_undo_graph', target)
  const ready = await call('graphit_get_canvas', target)
  assert.ok(ready.canUndo && ready.canRedo)
  const request = desktop.run(canvas().graph, canvasId, 'run')
  try {
    await t.waitFor(() => assert.equal(desktop.snapshot().live.prompts[0]?.canvasId, canvasId), { timeout: 30_000 })
    const locked = await call('graphit_get_canvas', target)
    assert.equal(locked.canUndo, false)
    assert.equal(locked.canRedo, false)
    await denied('graphit_undo_graph', target)
    await denied('graphit_redo_graph', target)
    await denied('graphit_clean_graph', target)
  } finally {
    await desktop.stop(canvasId)
    await request
  }
  const unlocked = await call('graphit_get_canvas', target)
  assert.ok(unlocked.canUndo && unlocked.canRedo)
  const { canvas: before } = await call('graphit_edit_node', { ...node, title: 'Report' })
  const { runId, dispatchId } = await call('graphit_start_run', { ...target, requestId: 'report' })
  const run = await call('graphit_wait_run', { ...target, runId, dispatchId })
  assert.equal(run.status, 'completed')
  const completed = canvas()
  assert.equal(completed.graph.nodes.at(-1).additionOf, node.nodeId)
  assert.deepEqual((await call('graphit_undo_graph', target)).canvas.graph, before.graph)
  assert.deepEqual(canvas().progress, completed.progress)
  assert.deepEqual(canvas().activity, completed.activity)
  assert.equal(canvas().run.status, 'completed')
  assert.deepEqual((await call('graphit_redo_graph', target)).canvas.graph, completed.graph)
  assert.deepEqual(canvas().progress, completed.progress)
  await call('graphit_set_node_inputs', { ...node, instruction: 'Changed' })
  assert.deepEqual(canvas().progress, [])
  await call('graphit_undo_graph', target)
  assert.deepEqual(canvas().graph, completed.graph)
  assert.deepEqual(canvas().progress, [])
})

test('both clients pass the artifact need independently of detached producer output after reopening', async t => {
  const { host, folder, target, set, canvas } = await fixture(t)
  simulateCodex(t, folder)
  const context = { excludedParents: ['structure'] }
  await set({ context, needs: [artifact] })
  host.restart()
  const { graph } = canvas()
  const child = graph.nodes.find(node => node.id === target.nodeId)
  assert.deepEqual(child.context, context)
  assert.deepEqual(child.needs, [artifact])
  for (const caller of [host.desktop, host.external]) {
    const result = await caller.run(graph, target.canvasId, 'run')
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.buildDecisions.map(({ childId, need, state }) => [childId, need, state]),
      [[target.nodeId, artifact, 'declared']])
    const { progress } = canvas()
    assert.deepEqual(progress.map(item => item.nodeId).sort(), ['docs', 'files', 'overview', 'structure'])
    const prompt = JSON.parse(JSON.parse(progress.find(item => item.nodeId === target.nodeId).output).input[0])
    assert.deepEqual(prompt.buildDecisions, result.buildDecisions)
    assert.deepEqual(prompt.upstream.map(({ id }) => id), ['docs'])
  }
})

test('HTTP and desktop launches treat desktop build names as project needs even in the source checkout', async t => {
  const { host, desktop, folder, target, set, call, canvas } = await fixture(t)
  simulateCodex(t, folder)
  // A disposable source checkout with a build script that would record any launch.
  const root = join(folder, 'apps', 'desktop')
  const marker = join(root, 'invoked')
  for (const dir of ['src', 'scripts', 'assets']) mkdirSync(join(root, dir), { recursive: true })
  for (const path of ['../../package.json', '../../package-lock.json', 'package.json', 'tsconfig.json',
    'src/main.ts', 'src/renderer.tsx', 'src/preload.ts', 'src/index.html', 'assets/icon.svg']) {
    writeFileSync(join(root, path), '{}')
  }
  writeFileSync(join(root, 'src/runtime-capabilities.json'), JSON.stringify(['Project preview']))
  for (const script of ['build', 'package']) {
    writeFileSync(join(root, 'scripts', script + '.mjs'),
      "import { writeFileSync } from 'node:fs'; writeFileSync(" + JSON.stringify(marker) + ", 'called')")
  }
  const { projectId, canvasId, nodeId } = target
  const needs = [
    { ...artifact, target: 'Graphit.exe' },
    { ...runtime, target: 'Project preview' },
  ]
  await set({ needs })
  const { runId, dispatchId } = await call('graphit_start_run', { projectId, canvasId, requestId: 'check-needs' })
  const result = await call('graphit_wait_run', { projectId, canvasId, runId, dispatchId })
  assert.equal(result.status, 'completed')
  assert.deepEqual(result.blocked, [])
  assert.deepEqual(result.buildDecisions.map(d => [d.childId, d.need, d.state]),
    needs.map(need => [nodeId, need, 'declared']))
  assert.deepEqual(result.buildDecisions, canvas().run.buildDecisions)
  const local = await desktop.run(canvas().graph, canvasId, 'run')
  assert.equal(local.status, 'completed')
  assert.deepEqual(local.buildDecisions, result.buildDecisions)
  assert.equal(existsSync(marker), false)
  assert.equal(existsSync(join(host.userData, 'intermediate-builds')), false)
})

test('desktop and external runs deliver identical worker inputs for desktop and HTTP selections', async t => {
  const { host, desktop, folder, graph: configured, target, get, set, call, denied, canvas } = await fixture(t)
  const { projectId, canvasId, nodeId } = target
  simulateCodex(t, folder)
  const memo = await desktop.newCanvas(projectId)
  memo.graph.nodes[0].instruction = 'Collect notes.'
  await desktop.run(memo.graph, memo.id, 'run')
  const saved = desktop.snapshot().canvases.find(doc => doc.id === memo.id)
  const origin = { canvasId: memo.id, nodeId: memo.graph.startId, attemptId: saved.usageAttempts[0].attemptId }
  const output = saved.progress[0].output
  for (const [scope, text] of [['project', 'Keep this decision'], ['project', 'Hidden decision'], ['node', 'Memo only']]) {
    await desktop.pinResult(projectId, origin, output, { kind: 'decision', scope, text })
  }
  const [keep, hide, unavailable] = await desktop.listPins(projectId)
  await denied(write, { ...target, context: { excludedPins: [unavailable.id] } })

  const notes = await desktop.newCanvas(projectId)
  notes.graph.nodes[0].instruction = 'Reference material.'
  await desktop.save(notes.graph, notes.id)
  const patch = {
    title: '@Here', instruction: 'Read @Memo.',
    mentions: {
      title: [{ id: canvasId, start: 0, end: 5 }],
      instruction: [{ id: memo.id, nodeId: memo.graph.startId, start: 5, end: 10 }],
    },
    context: {
      excludedParents: ['structure'], includedAncestors: ['files'], excludedPins: [hide.id],
      references: [{ id: notes.id }, { id: canvasId, nodeId: 'docs' }], detachedMentions: [{ id: canvasId }],
    },
    needs: [source, runtime],
  }
  const node = configured.nodes.find(node => node.id === nodeId)
  node.resultEvidence = evidence
  const beforePatch = structuredClone(configured)
  Object.assign(node, patch)
  async function run(caller, input) {
    const result = await caller.run(input, canvasId, 'run')
    assert.equal(result.status, 'completed')
    return JSON.parse(canvas().progress.find(event => event.nodeId === nodeId).output)
  }
  const expected = await run(desktop, configured)
  const desktopSelection = await get()
  // Deliberately reset the configured graph to compare the HTTP selections.
  await desktop.save(beforePatch, canvasId, undefined, { graph: configured })
  const selected = await set(patch)
  assert.deepEqual(selected, desktopSelection)
  assert.deepEqual(selected.pins, [{ ...keep, included: true }, { ...hide, included: false }])
  const { canvas: inspected } = await call('graphit_get_canvas', { projectId, canvasId })
  assert.deepEqual(inspected.graph, configured)
  const actual = await run(host.external, inspected.graph)
  assert.deepEqual(actual, expected)
  const received = JSON.parse(actual.input[0])
  assert.deepEqual(received.upstream.map(item => [item.id, item.direct, item.output]), [
    ['files', false, 'Result of files'], ['docs', true, 'Result of docs'],
  ])
  assert.deepEqual(received.graphPosition.parents, ['docs', 'structure'])
  assert.deepEqual(received.resultEvidence, evidence)
  assert.deepEqual(received.buildDecisions.map(item => [item.need, item.state]), [[source, 'satisfied'], [runtime, 'declared']])
  assert.deepEqual(received.references.map(ref => ref.id), [memo.id, notes.id, canvasId])
  assert.equal(received.references[0].node.output, output)
  assert.equal(received.references[1].nodes[0].instruction, 'Reference material.')
  assert.equal(received.references[2].node.id, 'docs')
  assert.equal(received.references[2].node.output, undefined)
  assert.ok(actual.tools.includes('graphit_ancestor_output'))
  assert.match(actual.input.join(''), /Keep this decision/)
  assert.doesNotMatch(actual.input.join(''), /Hidden decision|Memo only|Result of structure/)

  const restored = await set({ context: { excludedPins: [], excludeEvidence: true } })
  assert.deepEqual(restored.pins, [{ ...keep, included: true }, { ...hide, included: true }])
  assert.ok(!canvas().progress.some(event => event.nodeId === nodeId))
  const sameGraph = canvas().graph
  const reversed = await run(desktop, sameGraph)
  assert.deepEqual(await run(host.external, sameGraph), reversed)
  assert.match(reversed.input.join(''), /Hidden decision/)
  assert.doesNotMatch(reversed.input.join(''), /Check the links|Follow up on broken URLs|Memo only/)
  assert.equal(JSON.parse(reversed.input[0]).resultEvidence, undefined)
})
