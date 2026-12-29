// node tests/external-mcp.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client, InMemoryTransport, ProtocolError } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { expectedTools, isolatedHost } from './external-mcp-host.mjs'

const list = 'graphit_list_targets', resolve = 'graphit_resolve_target'

function fixture(t) {
  const host = isolatedHost()
  const clients = []
  t.after(async () => {
    for (const client of clients) await client.close()
    await host.close()
  })
  async function connect(connectionId, authorize = () => true, allProjects) {
    const client = new Client({ name: 'external-client', version: 'test' })
    clients.push(client)
    const server = host.server({ connectionId, authorize, allProjects })
    const [local, remote] = InMemoryTransport.createLinkedPair()
    await server.connect(local)
    await client.connect(remote)
    return client
  }
  return { desktop: host.desktop, connect, root: host.root }
}

async function read(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args })
  assert.ok(!result.isError, JSON.stringify(result.content))
  assert.deepEqual(result.content.map(block => JSON.parse(block.text)), [result.structuredContent])
  return result.structuredContent
}

async function denied(client, args, name = resolve) {
  const result = await client.callTool({ name, arguments: args })
  assert.equal(result.isError, true, JSON.stringify(args))
  assert.equal(result.structuredContent, undefined)
  return result.content
}

test('a separate stdio client discovers and resolves a node without a worker, chat or mention', async t => {
  const client = new Client({ name: 'external-client', version: 'test' })
  t.after(() => client.close())
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(import.meta.dirname, 'external-mcp-host.mjs')], cwd: import.meta.dirname,
  }))
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), [list, resolve])
  const { connectionId, projects, canvases, nodes, chats } = await read(client, list)
  assert.ok(connectionId)
  assert.deepEqual(chats, [])
  const ids = { projectId: projects[0].projectId, canvasId: canvases[0].canvasId, nodeId: nodes[0].nodeId }
  assert.deepEqual(await read(client, resolve, ids), { connectionId, target: nodes[0] })
})

test('an independent MCP client discovers and resolves desktop targets without running or opening anything', async t => {
  const { desktop, connect } = fixture(t)
  const before = desktop.snapshot()
  const { canvases: [{ projectId, id: canvasId, graph }] } = before
  const connectionId = 'reader'
  const client = await connect(connectionId, undefined, () => true)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), expectedTools)
  const schema = tools.find(tool => tool.name === resolve).inputSchema
  assert.deepEqual(Object.keys(schema.properties).sort(), ['canvasId', 'chatId', 'nodeId', 'projectId'])
  assert.deepEqual(schema.required, ['projectId'])
  await assert.rejects(client.callTool({ name: 'graphit_steer_node', arguments: {} }), ProtocolError)
  assert.deepEqual((await read(client, list)).chats, [])
  assert.deepEqual(desktop.snapshot(), before)

  graph.title = 'Desktop edit'
  graph.nodes[0].instruction = 'Private instructions'
  await desktop.save(graph, canvasId)
  await desktop.openChat('quick', projectId)
  const session = desktop.snapshot()
  const expected = {
    connectionId,
    projects: [{ projectId, name: 'project' }],
    canvases: [{ projectId, canvasId, name: graph.title }],
    nodes: graph.nodes.map(node => ({ projectId, canvasId, nodeId: node.id, name: node.title })),
    chats: [{ projectId, chatId: 'quick' }],
  }
  assert.deepEqual(await read(client, list), expected)
  for (const target of [expected.projects[0], expected.canvases[0], expected.nodes[0], expected.chats[0]]) {
    const { name, ...ids } = target
    assert.deepEqual(await read(client, resolve, ids), { connectionId, target })
  }
  await client.close()
  assert.deepEqual(desktop.snapshot(), session)
})

test('resolution rejects ambiguous, mismatched and stale IDs even with an active canvas', async t => {
  const { desktop, connect, root } = fixture(t)
  const { canvases: [{ projectId, id: canvasId, graph }] } = desktop.snapshot()
  const nodeId = graph.nodes[0].id, chatId = 'temporary'
  const other = join(root, 'other')
  mkdirSync(other)
  const { project } = await desktop.openProject(other)
  const canvas = await desktop.newCanvas(project.id)
  await desktop.openChat(chatId, projectId)
  const client = await connect('reader')
  const before = desktop.snapshot()
  for (const args of [
    {}, { canvasId }, { projectId: ' ' }, { projectId: 'missing' }, { projectId, canvasId: null },
    { projectId, nodeId }, { projectId, canvasId, chatId },
    { projectId, canvasId, nodeId, chatId }, { projectId, connectionId: 'forged' },
    { projectId, canvasId: canvas.id }, { projectId: project.id, chatId },
    { projectId: project.id, canvasId: canvas.id, nodeId },
  ]) await denied(client, args)
  for (const args of [{ projectId }, { privateKey: 'sensitive' }, JSON.parse('{"__proto__":"sensitive"}')]) {
    assert.doesNotMatch(JSON.stringify(await denied(client, args, list)), /privateKey|sensitive/)
  }
  assert.deepEqual(desktop.snapshot(), before)
  await desktop.closeChat(chatId)
  await desktop.save({ ...graph, nodes: graph.nodes.slice(1), edges: [] }, canvasId, undefined, { graph })
  const after = desktop.snapshot()
  await denied(client, { projectId, chatId })
  await denied(client, { projectId, canvasId, nodeId })
  assert.deepEqual((await read(client, list)).chats, [])
  assert.deepEqual(desktop.snapshot(), after)
})

test('project and canvas commands reject missing, malformed and mismatched targets without editing the active tab', async t => {
  const { desktop, connect, root } = fixture(t)
  const { canvases: [{ projectId, id: canvasId }] } = desktop.snapshot()
  const folder = join(root, 'another-project')
  mkdirSync(folder)
  const { project } = await desktop.openProject(folder)
  const canvas = await desktop.newCanvas(project.id)
  const client = await connect('editor')
  const before = desktop.snapshot()
  for (const [name, args] of [
    ['graphit_list_projects', { projectId }],
    ['graphit_get_project', {}],
    ['graphit_get_project_rules', { projectId: 'missing' }],
    ['graphit_open_project', { folder: 'relative' }],
    ['graphit_open_project', { folder: join(root, 'missing') }],
    ['graphit_create_canvas', { projectId: 'missing' }],
    ['graphit_create_canvas', { projectId, modelSettings: { model: ' ' } }],
    ['graphit_create_canvas', { projectId, modelSettings: { unsupported: true } }],
    ['graphit_get_canvas', { projectId }],
    ['graphit_rename_canvas', { canvasId, title: 'Missing project' }],
    ['graphit_rename_canvas', { projectId, canvasId, title: null }],
    ['graphit_rename_canvas', { projectId, canvasId, title: 'Forged', graph: canvas.graph }],
    ['graphit_set_canvas_completed', { projectId, canvasId, completed: 'false' }],
  ]) await denied(client, args, name)
  for (const id of ['missing', canvas.id]) {
    const target = { projectId, canvasId: id }
    await denied(client, target, 'graphit_get_canvas')
    await denied(client, { ...target, title: 'Wrong canvas' }, 'graphit_rename_canvas')
    await denied(client, { ...target, completed: true }, 'graphit_set_canvas_completed')
  }
  assert.deepEqual(desktop.snapshot(), before)
})

test('canvas history availability respects discovery and project permissions for each direction', async t => {
  const { desktop, connect } = fixture(t)
  const { canvases: [{ id: canvasId, projectId }] } = desktop.snapshot()
  const target = { projectId, canvasId }
  let allowUndo = false
  const client = await connect('editor', request => {
    if (request.tool === 'graphit_undo_graph' && request.projectId === projectId) return allowUndo
    return request.tool !== 'graphit_redo_graph'
  })
  await read(client, 'graphit_rename_canvas', { ...target, title: 'New title' })
  assert.equal((await read(client, 'graphit_get_canvas', target)).canUndo, false)
  await denied(client, target, 'graphit_undo_graph')
  allowUndo = true
  assert.equal((await read(client, 'graphit_get_canvas', target)).canUndo, true)
  await read(client, 'graphit_undo_graph', target)
  assert.equal((await read(client, 'graphit_get_canvas', target)).canRedo, false)
  await assert.rejects(client.callTool({ name: 'graphit_redo_graph', arguments: target }), ProtocolError)
})

test('pending canvas titles follow desktop review restrictions and can be cleared after review', async t => {
  const { desktop, connect } = fixture(t)
  const { projects: [{ id: projectId }] } = desktop.snapshot()
  await desktop.proposeFollowUp(projectId, 'Check the result', { source: 'Result', quote: 'Draft' })
  const before = desktop.snapshot()
  const { id: canvasId, graph } = before.canvases.at(-1)
  const target = { projectId, canvasId }
  const client = await connect('editor')
  const { canvas } = await read(client, 'graphit_get_canvas', target)
  assert.equal(canvas.pending, true)
  assert.deepEqual(canvas.graph, graph)
  await assert.rejects(desktop.save({ ...graph, title: '' }, canvasId), /pending/)
  await denied(client, { ...target, title: '' }, 'graphit_rename_canvas')
  assert.deepEqual(desktop.snapshot(), before)
  await desktop.reviewCanvas(canvasId, 'accept')
  const cleared = await read(client, 'graphit_rename_canvas', { ...target, title: '' })
  assert.equal(cleared.canvas.pending, false)
  assert.equal(cleared.canvas.title, '')
  assert.equal(cleared.canvas.name, 'Untitled canvas')
  assert.equal(desktop.snapshot().canvases.at(-1).graph.title, '')
})

test('clients with the same name see only their authorized projects and tools, including after revocation', async t => {
  const { desktop, connect, root } = fixture(t)
  const { projects: [{ id }] } = desktop.snapshot()
  const secret = join(root, 'restricted-project')
  mkdirSync(secret)
  const { project: { id: projectId } } = await desktop.openProject(secret)
  await desktop.newCanvas(projectId)
  await desktop.openChat('restricted-chat', projectId)
  const before = desktop.snapshot()
  let granted = true
  const authorize = request => request.connectionId === 'full' ||
    (granted && (!request.projectId || request.projectId === id))
  const full = await connect('full', authorize)
  const limited = await connect('limited', authorize)
  const inventory = await read(limited, list)
  assert.equal(inventory.connectionId, 'limited')
  assert.deepEqual(inventory.projects, [{ projectId: id, name: 'project' }])
  assert.deepEqual(inventory.chats, [])
  assert.ok([...inventory.canvases, ...inventory.nodes].every(target => target.projectId === id))
  assert.doesNotMatch(JSON.stringify(await denied(limited, { projectId })), /restricted-project/)
  assert.equal((await read(limited, resolve, { projectId: id })).connectionId, 'limited')

  granted = false
  assert.deepEqual((await limited.listTools()).tools, [])
  await assert.rejects(limited.callTool({ name: resolve, arguments: { projectId: id } }), ProtocolError)
  assert.deepEqual(await read(full, resolve, { projectId }), {
    connectionId: 'full', target: { projectId, name: 'restricted-project' },
  })
  assert.deepEqual(desktop.snapshot(), before)
})

test('tool grants apply to discovery and direct calls, and authorization errors deny access', async t => {
  const { desktop, connect } = fixture(t)
  const { projects: [{ id: projectId }] } = desktop.snapshot()
  const limited = await connect('list-only', ({ tool }) => tool === list)
  assert.deepEqual((await limited.listTools()).tools.map(tool => tool.name), [list])
  assert.deepEqual((await read(limited, list)).projects, [{ projectId, name: 'project' }])
  await assert.rejects(limited.callTool({ name: resolve, arguments: { projectId } }), ProtocolError)

  const blocked = await connect('blocked', () => { throw new Error('Private policy details') })
  assert.deepEqual((await blocked.listTools()).tools, [])
  await assert.rejects(blocked.callTool({ name: list, arguments: {} }),
    error => error instanceof ProtocolError && !error.message.includes('Private policy details'))
})
