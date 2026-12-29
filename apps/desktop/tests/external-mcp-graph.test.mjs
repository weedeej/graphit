// node --test tests/external-mcp-graph.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { isolatedHost } from './external-mcp-host.mjs'

async function fixture(t) {
  const host = isolatedHost()
  const client = new Client({ name: 'graph-editor', version: 'test' })
  t.after(async () => {
    await client.close()
    await host.close()
  })
  const { desktop } = host
  const { projects: [{ id: projectId }] } = desktop.snapshot()
  const status = await host.startHttp()
  const url = status.urls.find(value => new URL(value).hostname === '127.0.0.1')
  const { key, token } = await desktop.createMcpKey([projectId])
  await client.connect(new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }))
  const { tools } = await client.listTools()
  function invoke(name, args) {
    const tool = tools.find(tool => tool.name === name)
    assert.ok(tool, name + ' must be discoverable with project access')
    assert.equal(tool.inputSchema.additionalProperties, false)
    return client.callTool({ name, arguments: { projectId, ...args } })
  }
  async function call(name, args) {
    const result = await invoke(name, args)
    assert.ok(!result.isError, name + ' ' + JSON.stringify(result.content))
    const { structuredContent: data } = result
    assert.equal(data.connectionId, key.id)
    if (data.canvas) {
      const saved = desktop.snapshot().canvases.find(doc => doc.id === data.canvas.canvasId)
      assert.equal(saved.projectId, projectId)
      assert.equal(data.canvas.projectId, projectId)
      if (args.canvasId) assert.equal(data.canvas.canvasId, args.canvasId)
      assert.deepEqual(data.canvas.graph, saved.graph)
      assert.deepEqual(data.canvas.groups, saved.groups ?? [])
    }
    return data
  }
  async function denied(name, args) {
    const before = desktop.snapshot()
    const result = await invoke(name, args)
    assert.equal(result.isError, true, name)
    assert.equal(result.structuredContent, undefined)
    assert.deepEqual(desktop.snapshot(), before)
    return result.content[0].text
  }
  return { host, desktop, projectId, url, token, call, denied, tools }
}

test('HTTP clients can create an empty canvas and undo adding its Start Node', async t => {
  const { desktop, projectId, tools, call, denied } = await fixture(t)
  const create = tools.find(tool => tool.name === 'graphit_create_canvas')
  assert.equal(create.inputSchema.properties.empty.type, 'boolean')
  await denied('graphit_create_canvas', { empty: 'true' })
  const { canvas: ordinary } = await call('graphit_create_canvas', {})
  assert.ok(ordinary.graph.startId)
  assert.deepEqual(ordinary.graph.nodes.map(node => node.id), [ordinary.graph.startId])
  const local = await desktop.newCanvas(projectId, undefined, true)
  const { canvas: { graph, canvasId } } = await call('graphit_create_canvas', { empty: true })
  assert.deepEqual(graph, local.graph)
  assert.deepEqual(graph.nodes, [])
  assert.deepEqual(graph.edges, [])
  assert.equal(graph.startId, undefined)
  const { nodeId, canvas: added } = await call('graphit_add_node', { canvasId, x: 0, y: 0 })
  assert.equal(added.graph.startId, nodeId)
  assert.deepEqual((await call('graphit_undo_graph', { canvasId })).canvas.graph, graph)
  assert.deepEqual((await call('graphit_redo_graph', { canvasId })).canvas.graph, added.graph)
})

test('HTTP graph tools author and reverse edits on the selected closed canvas', async t => {
  const { host, desktop, projectId, call, denied } = await fixture(t)
  const { canvases: [original] } = desktop.snapshot()
  const { canvas: created } = await call('graphit_create_canvas', {})
  const { canvasId, graph: { startId } } = created
  await desktop.setTabs([original.id], original.id)
  const edit = (name, args) => call(name, { canvasId, ...args })
  const title = 'Plan', instruction = 'Read the brief.'
  await edit('graphit_edit_node', { nodeId: startId, title, instruction })
  const inspected = await edit('graphit_get_node', { nodeId: startId })
  assert.equal(inspected.projectId, projectId)
  assert.equal(inspected.canvasId, canvasId)
  assert.deepEqual(inspected.node, { ...created.graph.nodes[0], title, instruction })
  const { canvas: cleared } = await edit('graphit_edit_node', { nodeId: startId, title: '' })
  assert.deepEqual(cleared.graph.nodes[0], { ...created.graph.nodes[0], instruction })

  const next = { x: 500, y: 64, title: 'Draft', instruction: 'Write a draft.' }
  const { nodeId, canvas: added } = await edit('graphit_add_node', { ...next, port: { id: startId, outgoing: true } })
  assert.equal(added.pending, false)
  assert.deepEqual(added.graph.nodes.at(-1), { id: nodeId, ...next })
  const edge = { source: startId, target: nodeId }
  assert.deepEqual(added.graph.edges, [edge])
  const positions = [{ nodeId: startId, x: -32, y: 130 }, { nodeId, x: 412, y: 200 }]
  const { canvas: moved } = await edit('graphit_move_nodes', { positions })
  assert.deepEqual(moved.graph.nodes.map(({ id, x, y }) => ({ nodeId: id, x, y })), positions)
  const { canvas: split } = await edit('graphit_disconnect_nodes', edge)
  assert.deepEqual(split.graph.edges, [])
  assert.equal((await edit('graphit_set_start_node', { nodeId })).canvas.graph.startId, nodeId)
  assert.equal((await edit('graphit_set_start_node', { nodeId: startId })).canvas.graph.startId, startId)
  assert.deepEqual((await edit('graphit_connect_nodes', edge)).canvas.graph.edges, [edge])

  const nodeIds = [startId, nodeId]
  const { groupId, canvas: grouped } = await edit('graphit_group_nodes', { nodeIds })
  assert.deepEqual(grouped.groups, [{ id: groupId, ids: nodeIds, collapsed: false }])
  for (const collapsed of [true, false]) {
    const result = await edit('graphit_set_group_collapsed', { groupId, collapsed })
    assert.equal(result.canvas.groups[0].collapsed, collapsed)
  }
  const { canvas: ungrouped } = await edit('graphit_ungroup_nodes', { groupId })
  assert.deepEqual(ungrouped.groups, [])
  assert.deepEqual(ungrouped.graph, moved.graph)
  const { canvas: removed } = await edit('graphit_remove_nodes', { nodeIds: [nodeId] })
  assert.deepEqual(removed.graph.nodes, [moved.graph.nodes[0]])
  assert.deepEqual(removed.graph.edges, [])
  await denied('graphit_get_node', { canvasId, nodeId })

  const session = desktop.snapshot()
  assert.equal(session.activeId, original.id)
  assert.deepEqual(session.tabs, [original.id])
  assert.deepEqual(session.canvases.find(c => c.id === original.id), original)
  host.restart()
  assert.deepEqual(host.desktop.snapshot().canvases.find(c => c.id === canvasId).graph, removed.graph)
})

test('HTTP Clean graph and removing grouped nodes undo as single edits on a closed canvas', async t => {
  const { host, desktop, call, denied } = await fixture(t)
  const { canvases: [example] } = desktop.snapshot()
  const modelSettings = { model: 'canvas-choice' }
  const { canvas: { canvasId, graph: { startId } } } = await call('graphit_create_canvas', { modelSettings })
  await desktop.setTabs([example.id], example.id)
  const target = { canvasId }
  const edit = async (name, args) => (await call(name, { ...target, ...args })).canvas
  const empty = await call('graphit_get_canvas', target)
  assert.equal(empty.canUndo, false)
  assert.equal(empty.canRedo, false)
  await denied('graphit_clean_graph', target)
  await denied('graphit_undo_graph', target)
  const { nodeId, canvas: before } = await call('graphit_add_node', {
    canvasId, x: 0, y: 800, port: { id: startId, outgoing: false },
  })
  assert.deepEqual(before.graph.edges, [{ source: nodeId, target: startId }])
  const cleaned = await edit('graphit_clean_graph')
  assert.deepEqual(cleaned.graph.edges, before.graph.edges)
  assert.ok(cleaned.graph.nodes[1].x < cleaned.graph.nodes[0].x)
  await edit('graphit_clean_graph')
  assert.deepEqual((await edit('graphit_undo_graph')).graph, before.graph)
  assert.deepEqual((await edit('graphit_redo_graph')).graph, cleaned.graph)

  const { groupId } = await call('graphit_group_nodes', { canvasId, nodeIds: [startId, nodeId] })
  const grouped = await edit('graphit_set_group_collapsed', { groupId, collapsed: true })
  const removed = await edit('graphit_remove_nodes', { nodeIds: [startId, nodeId] })
  assert.deepEqual(removed.graph, { title: '', nodes: [], edges: [], modelSettings })
  assert.deepEqual(removed.groups, [])
  const undone = await edit('graphit_undo_graph')
  assert.deepEqual(undone.graph, cleaned.graph)
  assert.deepEqual(undone.groups, grouped.groups)
  await edit('graphit_set_group_collapsed', { groupId, collapsed: false })
  assert.deepEqual((await edit('graphit_redo_graph')).graph, removed.graph)
  const back = await edit('graphit_undo_graph')
  assert.deepEqual(back.groups, [{ ...grouped.groups[0], collapsed: false }])
  await edit('graphit_remove_nodes', { nodeIds: [nodeId] })
  await denied('graphit_redo_graph', target)
  const recovered = await edit('graphit_undo_graph')
  assert.deepEqual(recovered.graph, back.graph)
  assert.deepEqual(recovered.groups, back.groups)
  assert.deepEqual(desktop.snapshot().tabs, [example.id])
  host.restart()
  const saved = host.desktop.snapshot().canvases.find(doc => doc.id === canvasId)
  assert.deepEqual(saved.graph, back.graph)
  assert.deepEqual(saved.groups, back.groups)
})

test('history follows the authenticated key and canvas and cannot overwrite newer edits', async t => {
  const { desktop, projectId, token, url, call, denied } = await fixture(t)
  const { canvases: [{ id: canvasId, graph }] } = desktop.snapshot()
  const target = { canvasId }
  const nodeId = graph.nodes[0].id
  const read = () => call('graphit_get_canvas', target)
  const { canvas: renamed } = await call('graphit_rename_canvas', { canvasId, title: 'Notes' })
  await call('graphit_set_node_inputs', { canvasId, nodeId, instruction: 'Read notes.' })
  const configured = (await read()).canvas.graph
  await call('graphit_set_model_settings', { canvasId, nodeId, modelSettings: { model: 'custom' } })
  assert.equal((await read()).canUndo, true)
  assert.deepEqual((await call('graphit_undo_graph', target)).canvas.graph, configured)
  assert.deepEqual((await call('graphit_undo_graph', target)).canvas.graph, renamed.graph)
  assert.deepEqual((await call('graphit_undo_graph', target)).canvas.graph, graph)
  assert.equal((await read()).canUndo, false)
  assert.equal((await read()).canRedo, true)
  const { canvas: other } = await call('graphit_create_canvas', {})
  await denied('graphit_redo_graph', { canvasId: other.canvasId })
  await denied('graphit_redo_graph', { canvasId, connectionId: 'another-key' })

  async function connect(bearer) {
    const client = new Client({ name: 'reader', version: 'test' })
    t.after(() => client.close())
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + bearer } },
    }))
    return (name, args) => client.callTool({ name, arguments: { projectId, canvasId, ...args } })
  }
  const reconnected = await connect(token)
  assert.deepEqual((await reconnected('graphit_redo_graph')).structuredContent.canvas.graph, renamed.graph)
  const second = await connect((await desktop.createMcpKey([projectId])).token)
  const fresh = (await second('graphit_get_canvas')).structuredContent
  assert.equal(fresh.canUndo, false)
  assert.equal(fresh.canRedo, false)
  assert.equal((await second('graphit_undo_graph')).isError, true)
  assert.ok(!(await second('graphit_edit_node', { nodeId, title: 'Other author' })).isError)
  await denied('graphit_undo_graph', target)
  await denied('graphit_redo_graph', target)
  assert.deepEqual((await second('graphit_undo_graph')).structuredContent.canvas.graph, renamed.graph)
  await denied('graphit_redo_graph', target)
  await call('graphit_edit_node', { canvasId, nodeId, title: 'Latest' })
  const current = desktop.snapshot().canvases.find(canvas => canvas.id === canvasId)
  current.graph.title = 'Desktop'
  await desktop.save(current.graph, canvasId)
  assert.equal((await read()).canUndo, false)
  await denied('graphit_undo_graph', target)
  assert.deepEqual((await read()).canvas.graph, current.graph)
})

const proposal = {
  title: 'Documentation',
  nodes: [
    { id: 'draft', title: 'Draft', instruction: 'Write a draft.' },
    { id: 'check', title: 'Check', instruction: 'Verify examples.',
      needs: [{ kind: 'source', producerIds: ['draft'], reason: 'Read the draft.' }] },
    { id: 'format', title: 'Format', instruction: 'Check formatting.' },
  ],
  edges: [{ source: 'draft', target: 'check' }, { source: 'draft', target: 'format' }],
}

for (const command of ['graphit_edit_node', 'graphit_set_node_inputs']) {
  test(command + ' revises pending text in place and preserves review decisions through undo and redo', async t => {
    const { desktop, call, denied } = await fixture(t)
    const { canvas: { canvasId, graph } } = await call('graphit_propose_canvas', proposal)
    const [draft, check, format] = graph.nodes
    const target = { canvasId, nodeId: check.id }
    await denied(command, { ...target, title: 'Bypass review', pending: false })
    await denied(command, { ...target, nodeId: 'check', instruction: 'Use a proposal-local ID.' })
    const first = { title: 'Check links', instruction: 'Verify the links in the draft.' }
    const last = { title: 'Check sources', instruction: 'Verify the cited sources.' }
    let expected = check
    for (const patch of [{ title: first.title }, { instruction: first.instruction }, last]) {
      const result = await call(command, { ...target, ...patch })
      expected = { ...expected, ...patch }
      const { canvas } = await call('graphit_get_canvas', { canvasId })
      assert.equal(canvas.pending, true)
      assert.deepEqual(canvas.graph, { ...graph, nodes: [draft, expected, format] })
      if (command === 'graphit_edit_node') assert.deepEqual(result.canvas, canvas)
      else assert.deepEqual(result, await call('graphit_get_node_inputs', target))
    }
    await desktop.reviewCanvas(canvasId, 'accept', draft.id)
    const { canvas: mixed } = await call('graphit_review_canvas', { canvasId, nodeId: format.id, decision: 'reject' })
    assert.deepEqual(mixed.graph.nodes[1], expected)
    await denied('graphit_disconnect_nodes', { canvasId, source: draft.id, target: format.id })
    const undo = async () => (await call('graphit_undo_graph', { canvasId })).canvas.graph
    const redo = async () => (await call('graphit_redo_graph', { canvasId })).canvas.graph
    const earlier = { ...mixed.graph, nodes: mixed.graph.nodes.with(1, { ...check, ...first }) }
    assert.deepEqual(await undo(), earlier)
    assert.deepEqual(await redo(), mixed.graph)
    // Review with both an older and a newer revision in the edit history.
    assert.deepEqual(await undo(), earlier)
    const { canvas: accepted } = await call('graphit_review_canvas', { ...target, decision: 'accept' })
    assert.equal(accepted.pending, false)
    const approved = accepted.graph.nodes[1]
    assert.deepEqual({ ...approved, pending: true }, earlier.nodes[1])
    const revised = patch => ({ ...accepted.graph, nodes: accepted.graph.nodes.with(1, { ...approved, ...patch }) })
    assert.deepEqual(await redo(), revised(last))
    assert.deepEqual(await undo(), accepted.graph)
    assert.deepEqual(await undo(), revised({ instruction: check.instruction }))
    assert.deepEqual(await redo(), accepted.graph)
  })
}

test('HTTP proposals remain pending until explicit node or canvas review and preserve individual decisions', async t => {
  const { host, desktop, call, denied } = await fixture(t)
  const { activeId } = desktop.snapshot()
  const { canvas } = await call('graphit_propose_canvas', proposal)
  const { canvasId, graph } = canvas
  const [draft, check, format] = graph.nodes
  assert.equal(desktop.snapshot().activeId, activeId)
  assert.equal(canvas.pending, true)
  assert.ok(graph.nodes.every(node => node.pending && !node.rejected))
  assert.equal(graph.startId, draft.id)
  assert.notEqual(draft.id, 'draft')
  assert.deepEqual(check.needs[0].producerIds, [draft.id])
  const before = desktop.snapshot()
  assert.deepEqual((await call('graphit_get_canvas', { canvasId })).canvas, canvas)
  assert.deepEqual((await call('graphit_get_node', { canvasId, nodeId: check.id })).node, check)
  assert.deepEqual(desktop.snapshot(), before)
  await denied('graphit_set_node_inputs', { canvasId, nodeId: check.id, instruction: 'Remove needs.', needs: [] })
  await denied('graphit_add_node', { canvasId, x: 0, y: 0 })
  await denied('graphit_review_canvas', { canvasId, decision: 'accept', nodeId: 'draft' })
  await denied('graphit_review_canvas', { canvasId, decision: 'run' })

  const review = async args => (await call('graphit_review_canvas', { canvasId, ...args })).canvas
  const rejected = await review({ decision: 'reject', nodeId: format.id })
  assert.equal(rejected.pending, true)
  assert.equal(rejected.graph.nodes[2].rejected, true)
  const partial = await review({ decision: 'accept', nodeId: draft.id })
  assert.deepEqual(partial.graph.nodes.filter(n => n.pending), [check])
  await denied('graphit_review_canvas', { canvasId, decision: 'reject', nodeId: draft.id })
  await call('graphit_edit_node', { canvasId, nodeId: draft.id, title: 'Revised draft' })
  const approved = await review({ decision: 'accept' })
  assert.equal(approved.pending, false)
  assert.equal(approved.graph.nodes[0].title, 'Revised draft')
  assert.deepEqual(approved.graph.nodes.filter(n => n.rejected), [rejected.graph.nodes[2]])
  await denied('graphit_disconnect_nodes', { canvasId, source: draft.id, target: check.id })
  const reconsidered = await review({ decision: 'accept', nodeId: format.id })
  assert.ok(reconsidered.graph.nodes.every(n => !n.pending && !n.rejected))

  const { canvas: second } = await call('graphit_propose_canvas', proposal)
  const { canvas: declined } = await call('graphit_review_canvas', { canvasId: second.canvasId, decision: 'reject' })
  assert.ok(declined.graph.nodes.every(n => n.rejected && !n.pending))
  const { canvas: third } = await call('graphit_propose_canvas', proposal)
  const target = { canvasId: third.canvasId, nodeId: third.graph.startId }
  const title = '@Draft'
  const mentions = { title: [{ id: canvasId, nodeId: draft.id, start: 0, end: title.length }] }
  await call('graphit_set_node_inputs', { ...target, title, mentions })
  await denied('graphit_set_node_inputs', { ...target, mentions: { title: [] } })
  const instruction = 'Revise the draft.'
  const { canvas: outstanding } = await call('graphit_edit_node', { ...target, instruction })
  assert.deepEqual(outstanding.graph.nodes[0], { ...third.graph.nodes[0], title, mentions, instruction })
  host.restart()
  const restored = host.desktop.snapshot()
  assert.equal(restored.activeId, activeId)
  for (const saved of [reconsidered, declined, outstanding]) {
    const doc = restored.canvases.find(doc => doc.id === saved.canvasId)
    assert.deepEqual(doc.graph, saved.graph)
    assert.deepEqual(doc.progress, [])
    assert.equal(doc.run, undefined)
  }
})

test('desktop and HTTP reviews survive graph history and blocked removal identifies the dependent task', async t => {
  const { desktop, call, denied } = await fixture(t)
  const { canvas: { canvasId, graph } } = await call('graphit_propose_canvas', proposal)
  const [draft, check, format] = graph.nodes
  const target = { canvasId }
  await denied('graphit_clean_graph', target)
  await desktop.reviewCanvas(canvasId, 'accept', draft.id)
  await call('graphit_edit_node', { canvasId, nodeId: draft.id, title: 'Revised' })
  await call('graphit_review_canvas', { canvasId, decision: 'reject', nodeId: format.id })
  const { canvas: partial } = await call('graphit_undo_graph', target)
  assert.equal(partial.graph.nodes[0].title, draft.title)
  assert.ok(partial.graph.nodes[2].rejected)
  await desktop.reviewCanvas(canvasId, 'accept')
  await desktop.reviewCanvas(canvasId, 'accept', format.id)
  const { canvas: accepted } = await call('graphit_redo_graph', target)
  assert.equal(accepted.graph.nodes[0].title, 'Revised')
  assert.ok(accepted.graph.nodes.every(n => !n.pending && !n.rejected))
  for (const error of [
    await denied('graphit_disconnect_nodes', { canvasId, source: draft.id, target: check.id }),
    await denied('graphit_remove_nodes', { canvasId, nodeIds: [draft.id] }),
  ]) {
    assert.ok(error.includes(check.id))
    assert.match(error, /needs/)
  }
  const { canvas: undone } = await call('graphit_undo_graph', target)
  assert.ok(undone.graph.nodes.every(n => !n.pending && !n.rejected))
  await denied('graphit_undo_graph', target)
})

test('HTTP graph and review commands reject malformed graphs, mismatched targets and foreign projects', async t => {
  const { host, desktop, denied } = await fixture(t)
  const { canvases: [{ id: canvasId, graph }] } = desktop.snapshot()
  const { source, target } = graph.edges[0]
  const folder = join(host.root, 'other')
  mkdirSync(folder)
  const { project } = await desktop.openProject(folder)
  const canvas = await desktop.newCanvas(project.id)
  await desktop.proposeFollowUp(project.id, 'Review this', { source: 'Result', quote: 'Draft' })
  const pending = desktop.snapshot().canvases.at(-1)
  for (const scope of [{}, { projectId: project.id }]) {
    const foreign = { ...scope, canvasId: canvas.id }
    await denied('graphit_clean_graph', foreign)
    await denied('graphit_undo_graph', foreign)
    await denied('graphit_redo_graph', foreign)
    const selected = { ...scope, canvasId: canvas.id, nodeId: canvas.graph.startId }
    await denied('graphit_get_node', selected)
    await denied('graphit_edit_node', { ...selected, title: 'Changed' })
    const proposed = { ...scope, canvasId: pending.id, nodeId: pending.graph.startId }
    await denied('graphit_edit_node', { ...proposed, title: 'Changed' })
    await denied('graphit_set_node_inputs', { ...proposed, instruction: 'Changed' })
    await denied('graphit_review_canvas', { ...scope, canvasId: pending.id, decision: 'accept' })
  }
  await denied('graphit_propose_canvas', { ...proposal, projectId: project.id })
  for (const [name, args] of [
    ['graphit_add_node', { x: 0, y: 0, pending: false }],
    ['graphit_add_node', { x: 0, y: 0, port: { id: source, outgoing: true, nodeId: target } }],
    ['graphit_edit_node', { nodeId: source }],
    ['graphit_edit_node', { nodeId: source, title: 'Changed', rejected: true }],
    ['graphit_move_nodes', { positions: [{ nodeId: source, x: 10, y: 10 }, { nodeId: 'missing', x: 0, y: 0 }] }],
    ['graphit_group_nodes', { nodeIds: [source, source] }],
    ['graphit_remove_nodes', { nodeIds: [source, 'missing'] }],
    ['graphit_set_start_node', { nodeId: canvas.graph.startId }],
    ['graphit_connect_nodes', { source, target }],
    ['graphit_connect_nodes', { source, target: source }],
    ['graphit_connect_nodes', { source: target, target: source }],
    ['graphit_connect_nodes', { source, target: 'missing' }],
    ['graphit_disconnect_nodes', { source: target, target: source }],
  ]) await denied(name, { canvasId, ...args })
  await denied('graphit_propose_canvas', { ...proposal, edges: [] })
  await denied('graphit_propose_canvas', { ...proposal, nodes: [{ ...proposal.nodes[0], pending: false }], edges: [] })
  await denied('graphit_propose_canvas', { ...proposal, edges: [...proposal.edges, { source: 'check', target: 'draft' }] })
})
