// node tests/external-mcp-http.test.mjs
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { expectedTools, isolatedHost, profileWrites } from './external-mcp-host.mjs'

const list = 'graphit_list_targets', resolve = 'graphit_resolve_target'
const loopback = status => status.urls.find(url => new URL(url).hostname === '127.0.0.1')

async function getStatus(url, headers) {
  const [response] = await once(get(url, { agent: false, headers }), 'response')
  response.resume()
  return response.statusCode
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args })
  assert.ok(!result.isError, JSON.stringify(result.content))
  assert.deepEqual(result.content.map(block => JSON.parse(block.text)), [result.structuredContent])
  return result.structuredContent
}

async function fixture(t, headers = {}, profile) {
  const host = isolatedHost(undefined, undefined, profile)
  const clients = []
  t.after(async () => {
    for (const client of clients) await client.close()
    await host.close()
  })
  const status = await host.startHttp()
  assert.equal(status.error, undefined)
  assert.deepEqual(status.keys, [])
  const url = loopback(status)
  assert.ok(url)
  async function connect(token, options) {
    const client = new Client({ name: 'external-client', version: 'test' }, options)
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { ...headers, Authorization: 'Bearer ' + token } },
    }))
    return client
  }
  async function restart(client, token) {
    await client.close()
    host.restart()
    assert.equal(loopback(await host.startHttp()), url)
    return connect(token)
  }
  return { host, url, connect, restart }
}

test('HTTP discovery on a locked profile scopes each client and reflects desktop changes without starting work', async t => {
  const { host: { desktop, root }, connect } = await fixture(t)
  const before = desktop.snapshot()
  const { canvases: [{ projectId, id: canvasId, graph }] } = before
  const selected = await desktop.createMcpKey([projectId])
  const all = await desktop.createMcpKey('all')
  // Exercise the initialize handshake as well as per-request protocol negotiation.
  const limited = await connect(selected.token)
  const full = await connect(all.token, { versionNegotiation: { mode: { pin: '2026-07-28' } } })
  const read = client => client.callTool({ name: list, arguments: {} }).then(result => result.structuredContent)
  for (const client of [limited, full]) {
    const granted = client === full ? expectedTools : expectedTools.filter(name => !profileWrites.includes(name))
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), granted)
    assert.deepEqual((await read(client)).chats, [])
  }
  await assert.rejects(full.callTool({ name: 'graphit_request_user_input', arguments: {} }), /Tool unavailable/)
  await assert.rejects(full.callTool({
    name: 'graphit_restore_example', arguments: { projectId, canvasId, confirm: true },
  }), /Tool unavailable/)
  const ids = { projectId, canvasId, nodeId: graph.nodes[0].id }
  const node = await limited.callTool({ name: resolve, arguments: ids })
  assert.deepEqual(node.structuredContent, { connectionId: selected.key.id, target: { ...ids, name: graph.nodes[0].title } })
  assert.deepEqual(desktop.snapshot(), before)

  const folder = join(root, 'other-project')
  mkdirSync(folder)
  const { project } = await desktop.openProject(folder)
  const chat = { projectId: project.id, chatId: 'new-chat' }
  await desktop.openChat(chat.chatId, chat.projectId)
  const limitedData = await read(limited)
  assert.deepEqual(limitedData.projects, [{ name: 'project', projectId }])
  assert.deepEqual(limitedData.chats, [])
  const denied = await limited.callTool({ name: resolve, arguments: chat })
  assert.ok(denied.isError)
  assert.match(denied.content[0].text, /unavailable/)
  assert.doesNotMatch(JSON.stringify(denied), /other-project/)
  assert.notEqual(all.key.id, selected.key.id)
  const allowed = await full.callTool({ name: resolve, arguments: chat })
  assert.deepEqual(allowed.structuredContent, { connectionId: all.key.id, target: chat })

  await desktop.revokeMcpKey(selected.key.id)
  await assert.rejects(limited.listTools(), /Authorization Keys/)
  await assert.rejects(limited.callTool({ name: resolve, arguments: ids }), /Authorization Keys/)
  assert.deepEqual((await read(full)).chats, [chat])
})

test('HTTP on a fresh profile saves the first project and its first canvas across separate restarts', async t => {
  const { host, connect, restart } = await fixture(t, { Connection: 'close' }, { empty: true })
  const folder = join(host.root, 'first')
  mkdirSync(folder)
  const empty = { projects: [], canvases: [], tabs: [], activeId: '', live: { runs: [], prompts: [], steers: [], chats: [] } }
  assert.deepEqual(host.desktop.snapshot(), empty)
  const { key, token } = await host.desktop.createMcpKey('all')
  const client = await connect(token)
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), expectedTools)
  assert.deepEqual(host.desktop.snapshot(), empty)

  const { project, canvas: opened } = await call(client, 'graphit_open_project', { folder })
  const { projectId } = project
  assert.deepEqual(project, { projectId, name: 'first', folder })
  assert.equal(opened, null)
  const projectOnly = { ...empty, projects: [{ id: projectId, folder }] }
  assert.deepEqual(host.desktop.snapshot(), projectOnly)
  const summary = await call(client, 'graphit_get_project', { projectId })
  assert.deepEqual(summary, { connectionId: key.id, project, canvases: [] })
  assert.deepEqual(host.desktop.snapshot(), projectOnly)

  const next = await restart(client, token)
  assert.deepEqual(host.desktop.snapshot(), projectOnly)
  assert.deepEqual(await call(next, 'graphit_get_project', { projectId }), summary)
  assert.deepEqual(host.desktop.snapshot(), projectOnly)
  const { canvas } = await call(next, 'graphit_create_canvas', { projectId })
  const { canvasId, graph, lastInteractedAt } = canvas
  assert.equal(canvas.projectId, projectId)
  assert.deepEqual(graph.nodes.map(node => node.id), [graph.startId])
  const created = {
    ...projectOnly, activeId: canvasId, tabs: [canvasId],
    canvases: [{ id: canvasId, projectId, graph, lastInteractedAt, progress: [], activity: [] }],
  }
  assert.deepEqual(host.desktop.snapshot(), created)
  const target = { projectId, canvasId }
  const saved = await call(next, 'graphit_get_canvas', target)
  assert.deepEqual(saved, { connectionId: key.id, canvas, canUndo: false, canRedo: false })
  assert.deepEqual(host.desktop.snapshot(), created)

  const reopened = await restart(next, token)
  assert.deepEqual(host.desktop.snapshot(), created)
  assert.deepEqual(await call(reopened, 'graphit_get_canvas', target), saved)
  assert.deepEqual(host.desktop.snapshot(), created)
  const { canvases } = await call(reopened, 'graphit_get_project', { projectId })
  assert.deepEqual(canvases.map(item => item.canvasId), created.tabs)
  assert.deepEqual(host.desktop.snapshot(), created)
})

test('scoped HTTP clients can use healthy canvases while a damaged canvas stays unavailable', async t => {
  const { host, connect, restart } = await fixture(t, { Connection: 'close' })
  const { canvases: [healthy] } = host.desktop.snapshot()
  const { projectId } = healthy
  const other = join(host.root, 'private')
  mkdirSync(other)
  await host.desktop.openProject(other)
  const before = host.desktop.snapshot()
  const damaged = await host.desktop.newCanvas(projectId)
  const { token } = await host.desktop.createMcpKey([projectId])
  const client = await connect(token)
  const target = { projectId, canvasId: healthy.id }
  const saved = await call(client, 'graphit_get_canvas', target)
  assert.deepEqual(saved.canvas.graph, healthy.graph)
  const path = join(host.userData, 'canvases', damaged.id, 'canvas.json')
  const partial = readFileSync(path).subarray(0, -1)
  writeFileSync(path, partial)

  const recovered = await restart(client, token)
  assert.deepEqual(host.desktop.snapshot(), before)
  assert.deepEqual((await recovered.listTools()).tools.map(tool => tool.name).sort(),
    expectedTools.filter(name => !profileWrites.includes(name)))
  const { projects } = await call(recovered, 'graphit_list_projects')
  assert.deepEqual(projects.map(project => project.projectId), [projectId])
  const { canvases } = await call(recovered, 'graphit_get_project', { projectId })
  assert.deepEqual(canvases.map(canvas => canvas.canvasId), [healthy.id])
  const denied = await recovered.callTool({ name: 'graphit_get_canvas', arguments: { projectId, canvasId: damaged.id } })
  assert.equal(denied.isError, true)
  assert.match(denied.content[0].text, /unavailable/)
  assert.equal(denied.structuredContent, undefined)
  assert.deepEqual(await call(recovered, 'graphit_get_canvas', target), saved)
  assert.deepEqual(host.desktop.snapshot(), before)
  assert.deepEqual(readFileSync(path), partial)

  const { canvas } = await call(recovered, 'graphit_create_canvas', { projectId })
  const updated = host.desktop.snapshot()
  assert.equal(updated.activeId, canvas.canvasId)
  assert.deepEqual(updated.tabs, [healthy.id, canvas.canvasId])
  assert.deepEqual(updated.canvases.map(doc => doc.graph), [healthy.graph, canvas.graph])
  assert.deepEqual(readFileSync(path), partial)
  const reopened = await restart(recovered, token)
  assert.deepEqual(host.desktop.snapshot(), updated)
  assert.deepEqual(await call(reopened, 'graphit_get_canvas', target), saved)
  assert.deepEqual((await call(reopened, 'graphit_get_canvas', { projectId, canvasId: canvas.canvasId })).canvas, canvas)
  assert.deepEqual(readFileSync(path), partial)
})

test('HTTP and desktop reconnect recovered canvases without allowing a scoped key to grant folder access', async t => {
  const { host, connect, restart } = await fixture(t, { Connection: 'close' }, { empty: true })
  const folder = join(host.root, 'project')
  const other = join(host.root, 'other')
  mkdirSync(other)
  const { project } = await host.desktop.openProject(folder)
  const { project: second } = await host.desktop.openProject(other)
  const original = await host.desktop.newCanvas(project.id)
  const sibling = await host.desktop.newCanvas(second.id)
  const scoped = await host.desktop.createMcpKey([project.id])
  const { token } = await host.desktop.createMcpKey('all')
  for (const file of ['library.json', 'library.backup.json']) writeFileSync(join(host.userData, file), '{')
  const full = await restart(await connect(token), token)
  const limited = await connect(scoped.token)
  const tool = (await full.listTools()).tools.find(item => item.name === 'graphit_open_project')
  assert.equal(tool.inputSchema.properties.recoverProjectId.type, 'string')
  const { projects } = await call(limited, 'graphit_list_projects')
  assert.deepEqual(projects, [{ projectId: project.id, name: 'Choose folder', folder: '' }])
  const target = { folder, recoverProjectId: project.id }
  const before = host.desktop.snapshot()
  for (const [name, args] of [
    ['graphit_open_project', target],
    ['graphit_open_chat', { projectId: project.id }],
    ['graphit_get_project_rules', { projectId: project.id }],
  ]) {
    assert.equal((await limited.callTool({ name, arguments: args })).isError, true, name)
  }
  assert.deepEqual(host.desktop.snapshot(), before)

  const opened = await call(full, 'graphit_open_project', target)
  assert.deepEqual(opened.project, { projectId: project.id, name: 'project', folder })
  assert.equal(opened.canvas.canvasId, original.id)
  assert.deepEqual(opened.canvas.graph, original.graph)
  const local = await host.desktop.openProject(other, second.id)
  assert.deepEqual(local.project, second)
  assert.equal(local.canvas.id, sibling.id)
  assert.deepEqual((await call(limited, 'graphit_list_projects')).projects, [opened.project])
  assert.equal((await full.callTool({ name: 'graphit_open_project', arguments: { ...target, folder: other } })).isError, true)
  const restored = await restart(full, token)
  const saved = host.desktop.snapshot()
  assert.equal(saved.projects.length, 2)
  assert.equal(saved.canvases.length, 2)
  for (const expected of [project, second]) {
    assert.deepEqual(saved.projects.find(p => p.id === expected.id), expected)
    const summary = await call(restored, 'graphit_get_project', { projectId: expected.id })
    assert.equal(summary.project.folder, expected.folder)
  }
})

test('HTTP clients reuse known folders and inspect the same projects, rules and canvases as the desktop', async t => {
  const { host: { desktop, root }, connect } = await fixture(t)
  const folder = join(root, 'design brief')
  mkdirSync(folder)
  const alias = join(root, 'alias')
  symlinkSync(folder, alias, 'junction')
  const path = join(folder, 'AGENTS.md'), text = 'Use the project style guide.'
  writeFileSync(path, text)
  const full = await connect((await desktop.createMcpKey('all')).token)
  const initial = desktop.snapshot()
  const { project, canvas: empty } = await call(full, 'graphit_open_project', { folder })
  const { projectId } = project
  assert.deepEqual(project, { projectId, folder, name: 'design brief' })
  assert.equal(empty, null)
  assert.deepEqual(await desktop.openProject(folder), { project: { id: projectId, folder }, canvas: null })
  const { key, token } = await desktop.createMcpKey([projectId])
  const client = await connect(token)
  assert.deepEqual(await call(client, 'graphit_open_project', { folder: alias + '/.' }),
    { connectionId: key.id, project, canvas: null })
  assert.deepEqual(await call(client, 'graphit_get_project', { projectId }),
    { connectionId: key.id, project, canvases: [] })
  assert.deepEqual(desktop.snapshot(), { ...initial, projects: [...initial.projects, { id: projectId, folder }] })

  const { canvas } = await call(client, 'graphit_create_canvas', { projectId })
  assert.equal(desktop.snapshot().activeId, canvas.canvasId)
  const opened = await desktop.openProject(folder)
  assert.equal(opened.project.id, projectId)
  assert.equal(opened.canvas.id, canvas.canvasId)
  assert.deepEqual(opened.canvas.graph, canvas.graph)

  const again = await call(client, 'graphit_open_project', { folder: alias + '/.' })
  assert.deepEqual(again.project, project)
  assert.equal(again.canvas.canvasId, canvas.canvasId)
  const before = desktop.snapshot()
  assert.deepEqual(before.projects.filter(p => p.folder === folder).map(p => p.id), [projectId])
  assert.deepEqual(await call(client, 'graphit_list_projects'), { connectionId: key.id, projects: [project] })
  const summary = await call(client, 'graphit_get_project', { projectId })
  assert.deepEqual(summary.project, project)
  assert.deepEqual(summary.canvases, [{
    projectId, canvasId: canvas.canvasId, name: 'Untitled canvas', title: '', completed: false, pending: false,
    lastInteractedAt: before.canvases.find(c => c.id === canvas.canvasId).lastInteractedAt,
  }])
  const rules = await call(client, 'graphit_get_project_rules', { projectId })
  assert.deepEqual(rules, { connectionId: key.id, projectId, rules: [{ path, text }] })
  assert.deepEqual(rules.rules, await desktop.projectRules(projectId))
  assert.deepEqual(desktop.snapshot(), before)
})

test('HTTP canvas edits target closed tabs by ID and persist through completion and reopening', async t => {
  // Keep the client from reusing a pooled socket after the host restarts.
  const { host, connect } = await fixture(t, { Connection: 'close' })
  const { desktop } = host
  const { canvases: [original] } = desktop.snapshot()
  const folder = join(host.root, 'second')
  mkdirSync(folder)
  const { project } = await desktop.openProject(folder)
  const projectId = project.id
  const first = await desktop.newCanvas(projectId)
  const { token } = await desktop.createMcpKey([projectId])
  const client = await connect(token)
  const modelSettings = { model: 'test-model', effort: 'high' }
  const { canvas: created } = await call(client, 'graphit_create_canvas', { projectId, modelSettings })
  const { canvasId } = created
  const target = { projectId, canvasId }
  assert.notEqual(canvasId, first.id)
  assert.equal(created.projectId, projectId)
  assert.equal(desktop.snapshot().activeId, canvasId)
  assert.deepEqual(created.graph.modelSettings, modelSettings)
  assert.deepEqual(created.graph, desktop.snapshot().canvases.find(c => c.id === canvasId).graph)
  const graph = { ...original.graph, modelSettings }
  const groups = [{ id: 'group', ids: graph.nodes.map(node => node.id), collapsed: true }]
  await desktop.save(graph, canvasId, groups)
  await desktop.setTabs([original.id], original.id)
  const before = desktop.snapshot()
  const { canvas: saved } = await call(client, 'graphit_get_canvas', target)
  assert.deepEqual(saved.graph, graph)
  assert.deepEqual(saved.groups, groups)
  assert.deepEqual(desktop.snapshot(), before)

  const title = 'Release review'
  const { canvas: renamed } = await call(client, 'graphit_rename_canvas', { ...target, title })
  assert.deepEqual(renamed.graph, { ...graph, title })
  assert.deepEqual(renamed.groups, groups)
  assert.equal(renamed.title, title)
  assert.equal(renamed.name, title)
  assert.deepEqual((await call(client, resolve, target)).target, { ...target, name: title })
  const { canvas: done } = await call(client, 'graphit_set_canvas_completed', { ...target, completed: true })
  assert.equal(done.completed, true)
  const session = desktop.snapshot()
  assert.equal(session.activeId, original.id)
  assert.deepEqual(session.tabs, [original.id])
  assert.deepEqual(session.canvases.filter(c => c.id !== canvasId), before.canvases.filter(c => c.id !== canvasId))
  assert.deepEqual(session.canvases.find(c => c.id === canvasId).graph, renamed.graph)
  assert.equal(session.canvases.find(c => c.id === canvasId).completed, true)
  await client.close()
  host.restart()
  await host.startHttp()
  const next = await connect(token)
  assert.deepEqual((await call(next, 'graphit_get_canvas', target)).canvas, done)
  const { canvases } = await call(next, 'graphit_get_project', { projectId })
  assert.deepEqual(canvases.map(c => c.canvasId), [first.id, canvasId])
  assert.equal(canvases.find(c => c.canvasId === canvasId).completed, true)
  const restored = await call(next, 'graphit_set_canvas_completed', { ...target, completed: false })
  assert.equal(restored.canvas.completed, false)
  assert.deepEqual(restored.canvas.graph, renamed.graph)
  assert.deepEqual(restored.canvas.groups, groups)
  host.restart()
  const reopened = host.desktop.snapshot().canvases.find(c => c.id === canvasId)
  assert.equal(reopened.completed, false)
  assert.deepEqual(reopened.graph, renamed.graph)
  assert.deepEqual(reopened.groups, groups)
})

test('HTTP project grants exclude foreign data and cannot open unauthorized or new folders', async t => {
  const { host: { root, desktop }, connect } = await fixture(t)
  const { projects: [allowed] } = desktop.snapshot()
  const client = await connect((await desktop.createMcpKey([allowed.id])).token)
  const folder = join(root, 'restricted'), unopened = join(root, 'unopened')
  mkdirSync(folder)
  mkdirSync(unopened)
  writeFileSync(join(folder, 'AGENTS.md'), 'Private rules')
  const { project } = await desktop.openProject(folder)
  const projectId = project.id
  const canvas = await desktop.newCanvas(projectId)
  const target = { projectId, canvasId: canvas.id }
  const before = desktop.snapshot()
  assert.deepEqual((await call(client, 'graphit_list_projects')).projects,
    [{ projectId: allowed.id, folder: allowed.folder, name: 'project' }])
  for (const [name, args] of [
    ['graphit_open_project', { folder }],
    ['graphit_open_project', { folder: unopened }],
    ['graphit_get_project', { projectId }],
    ['graphit_get_project_rules', { projectId }],
    ['graphit_create_canvas', { projectId }],
    ['graphit_get_canvas', target],
    ['graphit_rename_canvas', { ...target, title: 'Unauthorized' }],
    ['graphit_set_canvas_completed', { ...target, completed: true }],
  ]) {
    const result = await client.callTool({ name, arguments: args })
    assert.equal(result.isError, true, name)
    assert.equal(result.structuredContent, undefined)
    assert.doesNotMatch(JSON.stringify(result.content), /restricted|unopened|Private rules/)
  }
  assert.deepEqual(desktop.snapshot(), before)
})

test('HTTP authorization rejects missing credentials, unrelated origins and scope mistakes', async t => {
  const { host: { desktop }, url } = await fixture(t)
  const { projects: [{ id }] } = desktop.snapshot()
  for (const invalid of [null, [], 'project', ['missing'], [id, id], [id, 'missing']]) {
    await assert.rejects(desktop.createMcpKey(invalid), /Choose specific projects/)
  }
  assert.deepEqual((await desktop.mcpServerStatus()).keys, [])
  const { key, token } = await desktop.createMcpKey([id])
  const auth = { Authorization: 'Bearer ' + token }
  for (const headers of [{}, { Authorization: 'Bearer ' + key.id }, { Authorization: 'Bearer ' + token + 'x' }]) {
    const response = await fetch(url, { method: 'POST', headers })
    assert.equal(response.status, 401)
    assert.match(response.headers.get('www-authenticate'), /^Bearer /)
    assert.match(await response.text(), /Authorization Keys/)
  }
  const otherOrigin = await fetch(url, { method: 'POST', headers: { ...auth, Origin: 'https://example.org' } })
  assert.equal(otherOrigin.status, 403)
  assert.equal(await getStatus(url, { ...auth, Host: 'example.org' }), 403)
  assert.equal((await fetch(url + '?key=untrusted', { headers: auth })).status, 404)
  await assert.rejects(desktop.revokeMcpKey('missing'), /Unknown MCP authorization key/)
  assert.deepEqual((await desktop.mcpServerStatus()).keys, [key])
})

test('a profile reuses its endpoint and grants after restart, without retaining the bearer secret', async t => {
  const { host, url, connect } = await fixture(t)
  const { key, token } = await host.desktop.createMcpKey('all')
  const saved = readFileSync(join(host.userData, 'mcp-server.json'), 'utf8')
  assert.ok(!saved.includes(token.split('.')[1]))
  host.restart()
  const reopened = await host.startHttp()
  assert.equal(loopback(reopened), url)
  assert.deepEqual(reopened.keys, [key])
  const client = await connect(token)
  const result = await client.callTool({ name: list, arguments: {} })
  assert.equal(result.structuredContent.connectionId, key.id)
  await host.desktop.revokeMcpKey(key.id)
  host.restart()
  assert.deepEqual((await host.startHttp()).keys, [])
  // Reconnect on a fresh socket after shutdown, outside the SDK's keep-alive pool.
  assert.equal(await getStatus(url, { Authorization: 'Bearer ' + token }), 401)
})

test('a second profile finds and remembers a free port without accepting the first profile’s keys', async t => {
  const { host, url } = await fixture(t)
  const other = isolatedHost()
  t.after(() => other.close())
  copyFileSync(join(host.userData, 'mcp-server.json'), join(other.userData, 'mcp-server.json'))
  const { token } = await host.desktop.createMcpKey('all')
  const next = loopback(await other.startHttp())
  assert.ok(next)
  assert.notEqual(next, url)
  assert.equal(await getStatus(next, { Authorization: 'Bearer ' + token }), 401)
  other.restart()
  assert.equal(loopback(await other.startHttp()), next)
})

test('shutdown during startup leaves the profile port available on reopen', async t => {
  const { host, url } = await fixture(t)
  host.restart()
  const pending = host.startHttp()
  host.restart()
  await assert.rejects(pending, /shut down/)
  assert.equal(loopback(await host.startHttp()), url)
})

test('an unreadable authorization file disables the endpoint and preserves the file', async t => {
  const host = isolatedHost()
  t.after(() => host.close())
  const path = join(host.userData, 'mcp-server.json')
  writeFileSync(path, 'corrupt')
  const status = await host.startHttp()
  assert.deepEqual(status.urls, [])
  assert.match(status.error, /mcp-server\.json/)
  await assert.rejects(host.desktop.createMcpKey('all'), /mcp-server\.json/)
  assert.equal(readFileSync(path, 'utf8'), 'corrupt')
})
