// node tests/external-mcp-http.test.mjs
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { isolatedHost } from './external-mcp-host.mjs'

const list = 'graphit_list_targets', resolve = 'graphit_resolve_target'
const loopback = status => status.urls.find(url => new URL(url).hostname === '127.0.0.1')

async function getStatus(url, headers) {
  const [response] = await once(get(url, { agent: false, headers }), 'response')
  response.resume()
  return response.statusCode
}

async function fixture(t) {
  const host = isolatedHost()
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
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }))
    return client
  }
  return { host, url, connect }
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
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), [list, resolve])
    assert.deepEqual((await read(client)).chats, [])
  }
  await assert.rejects(full.callTool({ name: 'graphit_request_user_input', arguments: {} }), /Tool unavailable/)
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
