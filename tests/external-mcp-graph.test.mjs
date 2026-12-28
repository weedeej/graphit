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
  }
  return { host, desktop, projectId, call, denied }
}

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
  await denied('graphit_edit_node', { canvasId, nodeId: draft.id, instruction: 'Bypass review' })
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
  const { canvas: outstanding } = await call('graphit_propose_canvas', proposal)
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

test('HTTP graph and review commands reject malformed graphs, mismatched targets and foreign projects', async t => {
  const { host, desktop, denied } = await fixture(t)
  const { canvases: [{ id: canvasId, graph }] } = desktop.snapshot()
  const { source, target } = graph.edges[0]
  const folder = join(host.root, 'other')
  mkdirSync(folder)
  const { project, canvas } = await desktop.openProject(folder)
  await desktop.proposeFollowUp(project.id, 'Review this', { source: 'Result', quote: 'Draft' })
  const pending = desktop.snapshot().canvases.at(-1)
  for (const scope of [{}, { projectId: project.id }]) {
    const selected = { ...scope, canvasId: canvas.id, nodeId: canvas.graph.startId }
    await denied('graphit_get_node', selected)
    await denied('graphit_edit_node', { ...selected, title: 'Changed' })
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
