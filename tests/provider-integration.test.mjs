// After packaging Graphit, run node tests/provider-integration.test.mjs [path/to/Graphit.exe].
// Uses the installed Codex CLI with an isolated profile and a loopback Responses endpoint.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { _electron } from 'playwright-core'

const key = 'graphit-test-key'
const model = 'local-test-model'

function reply(res, text) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const send = event => res.write('data: ' + JSON.stringify(event) + '\n\n')
  const response = { id: 'resp_test', model }
  const item = { id: 'msg_test', type: 'message', role: 'assistant', phase: 'final_answer' }
  send({ type: 'response.created', response })
  send({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } })
  send({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text })
  send({ type: 'response.output_item.done', output_index: 0,
    item: { ...item, content: [{ type: 'output_text', text }] } })
  send({ type: 'response.completed', response: { ...response, status: 'completed' } })
  res.end()
}

test('Bearer credentials work for model discovery, Quick Chat and nodes', () => exerciseProvider(false))
test('a custom header replaces Bearer credentials for model discovery, Quick Chat and nodes', () => exerciseProvider(true))

async function exerciseProvider(customHeader) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-provider-')))
  const workspace = join(profile, 'Example')
  const home = join(profile, 'codex')
  mkdirSync(workspace)
  mkdirSync(home)
  writeFileSync(join(profile, 'workspace.json'), JSON.stringify({ workspace }))
  writeFileSync(join(profile, 'graph.json'), JSON.stringify({
    title: 'Demo', nodes: [{ id: 'node', title: 'Draft', instruction: 'Write notes.', x: 0, y: 0 }], edges: [],
  }))
  const discoveries = []
  const requests = []
  const server = createServer(async (req, res) => {
    const authenticated = customHeader
      ? req.headers['x-api-key'] === key && !req.headers.authorization
      : req.headers.authorization === 'Bearer ' + key && !req.headers['x-api-key']
    if (req.method === 'GET' && req.url === '/v1/models') {
      discoveries.push(authenticated)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'other-model' }, { id: model }] }))
    }
    if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end()
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    const { model: requestedModel, text, stream } = JSON.parse(body)
    const structured = text?.format?.type === 'json_schema'
    requests.push({ model: requestedModel, stream, structured, authenticated })
    reply(res, structured
      ? JSON.stringify({ status: 'completed', output: 'Draft received', additions: [] })
      : 'Chat received')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/v1'
  const env = { ...process.env, CODEX_HOME: home, HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.OPENAI_API_KEY
  delete env.CODEX_API_KEY
  writeFileSync(join(home, 'config.toml'), 'check_for_update_on_startup = false\n[analytics]\nenabled = false\n')
  let app, page
  try {
    app = await _electron.launch({
      executablePath: resolve(process.argv[2] || 'release/Graphit/Graphit.exe'), args: ['--user-data-dir=' + profile], env,
    })
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    page = await app.firstWindow()
    const button = name => page.getByRole('button', { name, exact: true })
    const field = name => page.getByRole('combobox', { name, exact: true })
    await button('Settings').click()
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    await settings.getByRole('status', { name: 'Codex CLI' }).filter({ hasText: /\d+\.\d+\.\d+/ }).waitFor()
    await button('Add provider').click()
    await settings.getByLabel('Name', { exact: true }).fill('Loopback')
    await settings.getByLabel('Base URL').fill(url)
    assert.equal(await settings.getByLabel('Model ID').count(), 0)
    if (customHeader) {
      await button('Add header').click()
      await settings.getByLabel('Header name').fill('X-API-Key')
      await settings.getByLabel('Header value').fill(key)
    } else {
      await settings.getByLabel('API key').fill(key)
    }
    await button('Save').click()
    await button('Edit Loopback').waitFor()
    await button('Close settings').click()
    const saved = await page.evaluate(() => window.graphit.listProviders())
    assert.equal(saved[0].hasApiKey, !customHeader)
    assert.ok(!JSON.stringify(saved).includes(key))
    assert.ok(!readFileSync(join(profile, 'providers.json'), 'utf8').includes(key))
    await button('Quick Chat for Example').click()
    await button('Model settings').click()
    await field('Provider').selectOption({ label: 'Loopback' })
    await field('Model').selectOption(model)
    await page.keyboard.press('Escape')
    const message = page.getByRole('textbox', { name: 'Message' })
    await message.fill('Hello')
    await message.press('Enter')
    await page.getByRole('log').getByText('Chat received').waitFor()
    await button('Close chat').click()
    await page.reload()
    await button('Add canvas').click()
    await button('Start Node').click()
    await button('Model settings').click()
    assert.equal(await field('Provider').inputValue(), '')
    await field('Provider').selectOption({ label: 'Loopback' })
    await field('Model').selectOption(model)
    await page.keyboard.press('Escape')
    await page.getByLabel('Instructions', { exact: true }).fill('Write notes.')
    await button('Run').click()
    await page.getByRole('button', { name: /1 \/ 1/ }).waitFor()
    const { canvases, activeId } = await page.evaluate(() => window.graphit.load())
    assert.equal(canvases.find(canvas => canvas.id === activeId).progress[0].output, 'Draft received')
    assert.equal(canvases.find(canvas => canvas.graph.title === 'Demo').graph.nodes[0].modelSettings, undefined)
    assert.ok(!JSON.stringify(canvases).includes(key))
    assert.ok(discoveries.length && discoveries.every(Boolean))
    assert.deepEqual(requests, [false, true].map(structured => ({ model, stream: true, structured, authenticated: true })))

    const other = join(profile, 'Other')
    mkdirSync(other)
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
    }, other)
    await button('New Project').click()
    await button('Quick Chat for Other').click()
    await button('Model settings').click()
    assert.equal(await field('Provider').inputValue(), '')
  } catch (error) {
    console.error({ discoveries, requests }, await page?.locator('body').innerText())
    throw error
  } finally {
    await app?.close()
    server.close()
    rmSync(profile, { recursive: true, force: true, maxRetries: 10 })
  }
}
