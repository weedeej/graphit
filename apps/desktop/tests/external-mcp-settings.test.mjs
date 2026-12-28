// node tests/external-mcp-settings.test.mjs
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { isolatedHost } from './external-mcp-host.mjs'

const getModel = 'graphit_get_model_settings', setModel = 'graphit_set_model_settings'
const preferences = 'graphit_get_model_preferences', setPreference = 'graphit_set_model_preference'
const saveProvider = 'graphit_save_provider', listModels = 'graphit_list_models'
const apiKey = 'test-secret-key', header = 'test-secret-header'

async function fixture(t) {
  const host = isolatedHost({
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: value => Buffer.from(value).reverse(), decryptString: bytes => bytes.reverse().toString(),
  })
  const clients = []
  t.after(async () => {
    for (const client of clients) await client.close()
    await host.close()
  })
  const { canvases: [{ projectId, id: canvasId, graph }] } = host.desktop.snapshot()
  async function connect(scope = [projectId]) {
    const { urls } = await host.startHttp()
    const { key, token } = await host.desktop.createMcpKey(scope)
    const client = new Client({ name: 'settings-client', version: 'test' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(urls[0]), {
      requestInit: { headers: { Authorization: 'Bearer ' + token, Connection: 'close' } },
    }))
    const call = async (name, args = {}, error = false) => {
      const response = await client.callTool({ name, arguments: args })
      assert.doesNotMatch(JSON.stringify(response), /test-secret|encryptedKey|encryptedValue/)
      assert.equal(!!response.isError, error, name + ': ' + JSON.stringify(response.content))
      if (error) return assert.equal(response.structuredContent, undefined)
      assert.deepEqual(response.content.map(block => JSON.parse(block.text)), [response.structuredContent])
      const { connectionId, ...data } = response.structuredContent
      assert.equal(connectionId, key.id)
      return data
    }
    call.listTools = () => client.listTools()
    return call
  }
  return { host, connect, projectId, canvas: { projectId, canvasId }, node: { projectId, canvasId, nodeId: graph.nodes[0].id } }
}

test('profile settings match desktop checks, persist and can be disabled only by an all-projects client', async t => {
  const { host, connect } = await fixture(t)
  const scoped = await connect(), full = await connect('all')
  const update = 'graphit_set_auto_complete_days'
  assert.deepEqual(await scoped('graphit_get_codex_status'), { status: await host.desktop.codexStatus() })
  assert.deepEqual(await scoped('graphit_get_settings'), { autoCompleteDays: null })
  for (const [name, args] of [
    [update, { days: 7 }],
    [saveProvider, { name: 'Gateway', baseUrl: 'https://example.org' }],
    ['graphit_delete_provider', { id: 'provider', confirm: true }],
  ]) await assert.rejects(scoped(name, args), /Tool unavailable/)
  for (const args of [{}, { days: 0 }, { days: 1.5 }, { days: '7' }]) await full(update, args, true)
  assert.deepEqual(await full(update, { days: 7 }), { autoCompleteDays: 7 })
  assert.equal(host.desktop.snapshot().autoCompleteDays, 7)
  host.restart()
  const reopened = await connect('all')
  assert.deepEqual(await reopened('graphit_get_settings'), { autoCompleteDays: 7 })
  assert.deepEqual(await reopened(update, { days: null }), { autoCompleteDays: null })
  assert.equal(host.desktop.snapshot().autoCompleteDays, undefined)
})

test('provider edits retain saved credentials, model discovery and errors never expose them, and deletion clears defaults', async t => {
  const { host, connect, projectId, node } = await fixture(t)
  const full = await connect('all'), scoped = await connect()
  const remove = tool => tool.name === 'graphit_delete_provider'
  const { tools } = await scoped.listTools()
  assert.equal(tools.some(remove), false)
  const { inputSchema } = tools.find(tool => tool.name === listModels)
  assert.ok(inputSchema.properties.provider)
  assert.ok(!inputSchema.required?.includes('projectId'))
  assert.deepEqual((await full.listTools()).tools.find(remove).inputSchema.required.toSorted(), ['confirm', 'id'])
  let received
  const server = createServer((request, response) => {
    received = request.headers
    if (request.url !== '/v1/models') return response.writeHead(400).end(JSON.stringify(received))
    response.end(JSON.stringify({ data: [{ id: 'local-model' }, { id: received.authorization }, { id: received['x-token'] }] }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  const input = { name: 'Local', baseUrl, apiKey, headers: [{ name: 'X-Token', value: header }] }
  const { providers } = await full(saveProvider, input)
  const [{ id }] = providers
  assert.deepEqual(providers, [{ id, name: input.name, baseUrl, hasApiKey: true, headerNames: ['X-Token'] }])
  assert.deepEqual(providers, await host.desktop.listProviders())
  assert.deepEqual(await scoped('graphit_list_providers'), { providers })

  const update = { id, name: 'Renamed', baseUrl }
  await full(saveProvider, { ...update, baseUrl: 'https://example.org' }, true)
  await full(saveProvider, { ...input, headers: [{ name: 'X-Token', value: header, secret: apiKey }] }, true)
  await full(saveProvider, { ...update, baseUrl: baseUrl + '/invalid' })
  const catalog = { projectId, provider: id }
  await scoped(listModels, catalog, true)
  await scoped(listModels, { provider: id }, true)
  await assert.rejects(host.desktop.listModels(undefined, id), /HTTP 400/)
  await full(saveProvider, { ...update, headers: [{ name: 'X-Token' }] })
  const discovered = await scoped(listModels, catalog)
  assert.equal(received.authorization, 'Bearer ' + apiKey)
  assert.equal(received['x-token'], header)
  assert.deepEqual(discovered.models.map(item => item.model), ['local-model'])
  assert.deepEqual(discovered, await host.desktop.listModels(projectId, id))
  assert.deepEqual(await scoped(listModels, { provider: id }), discovered)
  assert.deepEqual(await host.desktop.listModels(undefined, id), discovered)
  for (const args of [{}, { provider: 'named-codex-provider' }, { provider: id, projectId: 'missing' }]) {
    await scoped(listModels, args, true)
    await assert.rejects(host.desktop.listModels(args.projectId, args.provider))
  }
  const modelSettings = { provider: id, model: discovered.models[0].model }
  await scoped(setModel, { ...node, modelSettings: { ...modelSettings, effort: 'high' } }, true)
  assert.deepEqual(await scoped(setModel, { ...node, modelSettings }), { modelSettings, effective: modelSettings })
  assert.deepEqual((await scoped(setModel, { ...node, modelSettings: null })).effective, null)
  await scoped(setPreference, { projectId, scope: 'quickChat', modelSettings })

  host.restart()
  const client = await connect('all')
  assert.deepEqual(await client(listModels, catalog), discovered)
  assert.equal(received.authorization, 'Bearer ' + apiKey)
  assert.equal(received['x-token'], header)
  const cleared = await client(saveProvider, { ...update, apiKey: '', headers: [] })
  assert.deepEqual(cleared.providers, [{ ...update, hasApiKey: false, headerNames: [] }])
  await client(listModels, catalog)
  assert.equal(received.authorization, undefined)
  assert.equal(received['x-token'], undefined)
  for (const args of [{ id }, { id, confirm: false }]) {
    await client('graphit_delete_provider', args, true)
    assert.deepEqual(await host.desktop.listProviders(), cleared.providers)
    assert.deepEqual((await client(preferences, { projectId })).modelPreferences.quickChat, modelSettings)
  }
  assert.deepEqual(await client('graphit_delete_provider', { id, confirm: true }), { providers: [] })
  await client(listModels, { provider: id }, true)
  await assert.rejects(host.desktop.listModels(undefined, id), /Provider unavailable/)
  assert.deepEqual(await host.desktop.listProviders(), [])
  assert.deepEqual(await client(preferences, { projectId }), { projectId, modelPreferences: {} })
  await client(setModel, { ...node, modelSettings }, true)
})

test('clients can inspect and reset canvas, node and open Quick Chat choices while preserving project defaults', async t => {
  const { host, connect, projectId, canvas, node } = await fixture(t)
  const { desktop } = host
  const call = await connect()
  const chosen = { model: 'custom', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'standard' }
  const override = { provider: 'named-codex-provider', model: 'override', effort: 'low' }
  const empty = { modelSettings: null, effective: null }
  assert.deepEqual(await call(getModel, node), empty)
  assert.deepEqual(await call(setModel, { ...canvas, modelSettings: chosen }), { modelSettings: chosen, effective: chosen })
  assert.deepEqual(desktop.snapshot().canvases[0].graph.modelSettings, chosen)
  assert.deepEqual(await call(getModel, node), { modelSettings: null, effective: chosen })
  assert.deepEqual(await call(setModel, { ...node, modelSettings: {} }), { modelSettings: {}, effective: {} })
  await call(setModel, { ...node, modelSettings: override })
  assert.deepEqual(desktop.snapshot().canvases[0].graph.nodes[0].modelSettings, override)

  const chat = { projectId, chatId: 'temporary' }
  await desktop.setModelPreference(projectId, 'quickChat', chosen)
  const defaults = { lastCanvas: chosen, quickChat: chosen }
  assert.deepEqual((await call(preferences, { projectId })).modelPreferences, defaults)
  await desktop.openChat(chat.chatId, projectId)
  assert.deepEqual(await call(getModel, chat), { modelSettings: chosen, effective: chosen })
  await call(setModel, { ...chat, modelSettings: override })
  assert.deepEqual(desktop.snapshot().live.chats[0].settings, override)
  await desktop.setChatModelSettings(chat.chatId, projectId, {})
  assert.deepEqual(await call(getModel, chat), { modelSettings: {}, effective: {} })
  assert.deepEqual(await call(setModel, { ...chat, modelSettings: null }), { modelSettings: chosen, effective: chosen })
  const agentNode = { model: chosen.model, serviceTier: 'default' }
  await call(setPreference, { projectId, scope: 'agentNode', modelSettings: agentNode })
  assert.deepEqual(desktop.snapshot().projects[0].modelPreferences, { ...defaults, agentNode })

  host.restart()
  const restored = await connect()
  await restored(getModel, chat, true)
  assert.deepEqual(await restored(getModel, node), { modelSettings: override, effective: override })
  assert.deepEqual(await restored(setModel, { ...node, modelSettings: null }), { modelSettings: null, effective: chosen })
  for (const scope of ['quickChat', 'agentNode']) await restored(setPreference, { projectId, scope, modelSettings: null })
  assert.deepEqual(await restored(setModel, { ...canvas, modelSettings: null }), empty)
  assert.deepEqual(await restored(getModel, node), empty)
  assert.deepEqual(await restored(preferences, { projectId }), { projectId, modelPreferences: {} })
  host.restart()
  const { projects, canvases } = host.desktop.snapshot()
  assert.equal(projects[0].modelPreferences, undefined)
  assert.equal(canvases[0].graph.modelSettings, undefined)
  assert.equal(canvases[0].graph.nodes[0].modelSettings, undefined)
})

test('unknown settings, missing choices and foreign targets fail without changing a project or chat', async t => {
  const { host, connect, projectId, canvas, node } = await fixture(t)
  const call = await connect()
  const folder = join(host.root, 'another-project')
  mkdirSync(folder)
  const { project } = await host.desktop.openProject(folder)
  const other = await host.desktop.newCanvas(project.id)
  const foreign = { projectId: project.id }, chatId = 'private'
  await host.desktop.openChat(chatId, project.id)
  const before = host.desktop.snapshot()
  for (const [name, args] of [
    [listModels, foreign], [preferences, foreign], [setPreference, { ...foreign, scope: 'agentNode', modelSettings: {} }],
    [setPreference, { projectId, scope: 'lastCanvas', modelSettings: {} }],
    [setPreference, { projectId, scope: 'quickChat' }], [setModel, node],
    ...[{ model: ' ' }, { provider: 'incomplete' }, { apiKey }, { cyberAccessProgram: 'invalid' }]
      .map(modelSettings => [setModel, { ...node, modelSettings }]),
  ]) await call(name, args, true)
  for (const ids of [
    { projectId }, { projectId, nodeId: node.nodeId }, { ...canvas, chatId }, { projectId, chatId },
    { projectId, canvasId: other.id }, { ...foreign, canvasId: other.id }, { ...foreign, chatId },
  ]) {
    await call(getModel, ids, true)
    await call(setModel, { ...ids, modelSettings: {} }, true)
  }
  assert.deepEqual(host.desktop.snapshot(), before)
})
