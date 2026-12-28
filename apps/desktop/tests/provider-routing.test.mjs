// node tests/provider-routing.test.mjs
// Exercise the desktop IPC handlers and the installed Codex CLI without opening Graphit.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const { outputFiles } = await build({
  entryPoints: ['src/main.ts'], bundle: true, write: false, platform: 'node', external: ['electron'],
})
const start = compileFunction(outputFiles[0].text, ['require', '__dirname', 'GRAPHIT_SOURCE_ROOT', 'setInterval'])

async function desktop(t, root, home) {
  const workspace = join(root, 'project')
  mkdirSync(workspace)
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ workspace }))
  const handlers = new Map()
  const app = Object.assign(new EventEmitter(), {
    commandLine: { getSwitchValue: name => name === 'user-data-dir' ? root : '' },
    setPath() {}, getPath: () => root, requestSingleInstanceLock: () => true, whenReady: async () => {},
  })
  const sender = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isCrashed: () => false, setWindowOpenHandler() {},
    session: {
      setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, async clearStorageData() {},
      protocol: { handle() {} }, webRequest: { onBeforeRequest() {} },
    },
    mainFrame: { isDestroyed: () => false, send() {} },
  })
  class BrowserWindow extends EventEmitter {
    webContents = sender
    isDestroyed() { return false }
    async loadFile(file) { sender.mainFrame.url = pathToFileURL(file).href }
  }
  const electron = {
    app, BrowserWindow, ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, Menu: { setApplicationMenu() {} },
    protocol: { registerSchemesAsPrivileged() {} }, session: { defaultSession: sender.session },
    safeStorage: {
      isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: value => Buffer.from(value).reverse(), decryptString: buffer => buffer.reverse().toString(),
    },
  }
  // Only the isolated profile's loopback providers can serve requests. Inherit no login or provider keys.
  const { PATH, SystemRoot, ComSpec, PATHEXT, TEMP, TMP } = process.env
  const env = { PATH, SystemRoot, ComSpec, PATHEXT, TEMP, TMP, HOME: root, USERPROFILE: root,
    CODEX_HOME: home, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' }
  const workers = []
  const processes = { ...childProcess, spawn(file, args, options) {
    const child = childProcess.spawn(file, args, { ...options, env })
    workers.push(once(child, 'close'))
    return child
  } }
  t.after(async () => {
    app.emit('before-quit')
    await Promise.all(workers)
    await rm(root, { recursive: true, force: true, maxRetries: 10 })
  })
  start(name => name === 'electron' ? electron : name === 'node:child_process' ? processes : require(name),
    root, root, () => ({ unref() {} }))
  await t.waitFor(() => assert.ok(handlers.has('connect')))
  return async (channel, ...args) => {
    const event = { sender, senderFrame: sender.mainFrame }
    const { value, error } = await handlers.get(channel)(event, ...structuredClone(args))
    if (error) throw new Error(error)
    return structuredClone(value)
  }
}

async function endpoint(t, requests, question) {
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url.endsWith('/responses')) return res.writeHead(404).end()
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    const { model, text, input, tools } = JSON.parse(body)
    const node = text?.format?.type === 'json_schema'
    const url = 'http://' + req.headers.host + req.url
    const id = requests.push({ url, model, node, input: JSON.stringify(input),
      bearer: req.headers.authorization, key: req.headers['x-api-key'] })
    // A gateway that echoes its own key must not leak it into the next provider's prompt.
    const answer = node ? JSON.stringify({ status: 'completed', output: 'Node received', additions: [] })
      : 'Reply from ' + model + (model === 'alpha-next' ? ' (dummy-alpha-key)' : '')
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = event => res.write('data: ' + JSON.stringify(event) + '\n\n')
    const response = { id: 'resp_' + id, model }
    send({ type: 'response.created', response })
    if (question && id === 1) {
      requests[0].tools = tools.flatMap(tool => (tool.tools ?? [tool]).map(entry => entry.name))
      const item = { id: 'fc_1', type: 'function_call', name: question.name, call_id: 'call_1',
        arguments: JSON.stringify({ questions: question.questions }) }
      send({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } })
      send({ type: 'response.output_item.done', output_index: 0, item })
    } else {
      const item = { id: 'msg_' + id, type: 'message', role: 'assistant', phase: 'final_answer' }
      send({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } })
      send({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: answer })
      send({ type: 'response.output_item.done', output_index: 0,
        item: { ...item, content: [{ type: 'output_text', text: answer }] } })
    }
    send({ type: 'response.completed', response: { ...response, status: 'completed' } })
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return 'http://127.0.0.1:' + server.address().port
}

for (const native of [true, false]) {
  const name = native ? 'request_user_input_async' : 'graphit_request_user_input'
  test('Codex continues the original node and provider after ' + name, async t => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-questions-')))
    const home = join(root, 'codex')
    mkdirSync(home)
    const requests = []
    const questions = [{ title: 'Which page?', options: ['Start', 'Finish'] }, { title: 'What headline?' }]
    const baseUrl = await endpoint(t, requests, { name, questions })
    const model = 'example-model'
    const catalog = join(home, 'catalog.json')
    writeFileSync(catalog, JSON.stringify({ models: [{
      slug: model, display_name: model, description: '', supported_reasoning_levels: [],
      shell_type: 'unified_exec', visibility: 'list', supported_in_api: true, priority: 1,
      base_instructions: 'Use the available tools.', support_verbosity: false,
      truncation_policy: { mode: 'tokens', limit: 10000 }, experimental_supported_tools: native ? [name] : [],
    }] }))
    writeFileSync(join(home, 'config.toml'), [
      'check_for_update_on_startup = false', 'model_catalog_json = ' + JSON.stringify(catalog),
      'model = "' + model + '"', 'model_provider = "project"', '[analytics]', 'enabled = false',
      '[model_providers.project]', 'name = "Project"', 'wire_api = "responses"', 'base_url = "' + baseUrl + '"',
    ].join('\n'))
    const invoke = await desktop(t, root, home)
    const { projects: [{ id: project }] } = await invoke('connect')
    await invoke('connected')
    const { id: activeId } = await invoke('new-canvas', project)
    const node = { id: 'page', title: 'Page', instruction: 'Edit the landing page.', x: 0, y: 0 }
    if (!native) {
      const [managed] = await invoke('save-provider', { name: 'Managed', baseUrl, apiKey: 'example-key' })
      node.modelSettings = { provider: managed.id, model }
    }
    const run = invoke('run', { title: 'Site', nodes: [node], edges: [] }, activeId, 'run')
    let pending
    await t.waitFor(async () => {
      const { canvases, live } = await invoke('connect')
      const canvas = canvases.find(entry => entry.id === activeId)
      pending = live.prompts[0]
      assert.ok(pending, canvas.progress[0]?.output)
      assert.equal(pending.nodeId, node.id)
      assert.equal(canvas.run.pendingDecisions[0].kind, 'input')
      // Native input returns immediately to the model. Its next final message
      // cannot complete this node before the user answers.
      if (native) assert.ok(requests.length > 1)
    }, { timeout: 30_000 })
    assert.ok(requests[0].tools.includes(name))
    assert.equal(requests[0].tools.includes('request_user_input_async'), native)
    const [page, headline] = pending.prompt.fields
    assert.deepEqual([page.label, headline.label], questions.map(entry => entry.title))
    assert.deepEqual(page.options.map(entry => entry.label), questions[0].options)
    assert.equal(headline.type, 'text')
    await invoke('answer-prompt', pending.id, pending.attemptId, {
      action: 'send', values: { [page.id]: 'Finish', [headline.id]: 'Ready to go' },
    })
    const result = await run
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.pendingDecisions, [])
    assert.ok(requests.every(request => request.model === model && request.node &&
      request.bearer === (native ? undefined : 'Bearer example-key')))
    assert.match(requests.at(-1).input, /Edit the landing page/)
    assert.match(requests.at(-1).input, /Ready to go/)
    assert.match(requests.at(-1).input, /userAnswers/)
    const { canvases, live } = await invoke('connect')
    const canvas = canvases.find(entry => entry.id === activeId)
    assert.equal(canvas.progress[0].output, 'Node received')
    assert.deepEqual(canvas.usageAttempts.map(attempt => attempt.attemptId), [pending.attemptId])
    assert.ok(canvas.activity.some(event => event.kind === 'prompt-reply'))
    assert.doesNotMatch(JSON.stringify(canvas.activity), /Which page|Ready to go|graphit_request_user_input/)
    assert.deepEqual(live.prompts, [])
  })
}

async function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-routing-')))
  const home = join(root, 'codex')
  mkdirSync(home)
  const requests = []
  const first = await endpoint(t, requests)
  const second = await endpoint(t, requests)
  const configure = url => writeFileSync(join(home, 'config.toml'), [
    'check_for_update_on_startup = false', 'model_provider = "project"', 'model = "project-model"',
    '[analytics]', 'enabled = false', '[model_providers.project]', 'name = "Project"',
    'wire_api = "responses"', 'base_url = "' + url + '"',
  ].join('\n'))
  configure(first + '/default')
  const invoke = await desktop(t, root, home)
  const { projects: [{ id: project }] } = await invoke('connect')
  await invoke('connected')
  const { id: activeId } = await invoke('new-canvas', project)
  await invoke('open-chat', 'chat', project)
  const send = (message, settings) => invoke('send-chat', message, 'chat', project, message, settings, [])
  let count = 0
  function received(baseUrl, model, { bearer, key, node = false } = {}) {
    assert.equal(requests.length, ++count)
    const { input, ...route } = requests.at(-1)
    assert.deepEqual(route, { url: baseUrl + '/responses', model, node, bearer, key })
    assert.doesNotMatch(input, /dummy-(alpha|beta)/)
    return input
  }
  return { first, second, configure, activeId, invoke, send, received, requests }
}

test('one open Quick Chat routes follow-ups to the latest provider, model and credentials', async t => {
  const { first, second, activeId, invoke, send, received, requests } = await fixture(t)
  const [alpha] = await invoke('save-provider', { name: 'Alpha', baseUrl: first + '/alpha', apiKey: 'dummy-alpha-key' })
  const header = value => [{ name: 'X-API-Key', value }]
  const [, beta] = await invoke('save-provider', {
    name: 'Beta', baseUrl: second + '/beta', headers: header('dummy-beta-key'),
  })
  const a = { provider: alpha.id, model: 'alpha-model' }
  const b = { provider: beta.id, model: 'beta-model' }
  await send('Begin here', a)
  const auth = { bearer: 'Bearer dummy-alpha-key' }
  received(alpha.baseUrl, a.model, auth)
  await send('Change just the model', { ...a, model: 'alpha-next' })
  received(alpha.baseUrl, 'alpha-next', auth)
  await send('Move to Beta', b)
  const context = received(beta.baseUrl, b.model, { key: 'dummy-beta-key' })
  for (const text of ['Begin here', 'Reply from alpha-model', 'Change just the model', 'Reply from alpha-next', 'Move to Beta']) {
    assert.ok(context.includes(text), text)
  }
  const key = 'dummy-beta-rotated'
  await invoke('save-provider', { ...beta, headers: header(key) })
  await send('After rotating credentials', b)
  received(beta.baseUrl, b.model, { key })
  const moved = second + '/updated'
  await invoke('save-provider', { ...beta, baseUrl: moved })
  await send('After editing the URL', b)
  received(moved, b.model, { key })
  await send('Back to Alpha', a)
  const back = received(alpha.baseUrl, a.model, auth)
  assert.match(back, /Begin here/)
  assert.match(back, /After editing the URL/)
  assert.match(back, /Reply from beta-model/)

  const node = { id: 'node', title: 'Notes', instruction: 'Write notes.', x: 0, y: 0,
    modelSettings: { provider: beta.id, model: 'node-model' } }
  await invoke('run', { title: 'Explicit', nodes: [node], edges: [] }, activeId, 'run')
  received(moved, 'node-model', { key, node: true })
  await invoke('delete-provider', alpha.id)
  const count = requests.length
  await assert.rejects(send('Do not reroute', a), /unavailable/i)
  assert.equal(requests.length, count)
  await send('Use the project default')
  const recovered = received(first + '/default', 'project-model')
  assert.match(recovered, /Back to Alpha/)
  assert.doesNotMatch(recovered, /Do not reroute/)
  const { live: { chats } } = await invoke('connect')
  assert.deepEqual(chats.map(chat => chat.id), ['chat'])
  assert.deepEqual(chats[0].turns.map(turn => turn.text), [
    'Begin here', 'Change just the model', 'Move to Beta', 'After rotating credentials', 'After editing the URL',
    'Back to Alpha', 'Do not reroute', 'Use the project default',
  ])
})

test('an open Quick Chat respects edits to default and named Codex provider endpoints', async t => {
  const { first, second, configure, send, received } = await fixture(t)
  await send('Use the project default')
  received(first + '/default', 'project-model')
  configure(second + '/default')
  await send('Use the updated default')
  assert.match(received(second + '/default', 'project-model'), /Use the project default/)
  const named = { provider: 'project', model: 'named-model' }
  await send('Use a named provider', named)
  received(second + '/default', named.model)
  configure(first + '/edited')
  await send('After editing the named provider', named)
  assert.match(received(first + '/edited', named.model), /Use a named provider/)
})
