// node tests/desktop-continuity.test.mjs
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'

// Run the desktop entry point in memory. Substitute Electron and Codex.
const require = createRequire(import.meta.url)
const { outputFiles } = await build({
  entryPoints: ['src/main.ts'], bundle: true, write: false, platform: 'node',
  external: ['electron'],
  define: { 'process.env.GRAPHIT_CODEX': 'process.execPath' },
})
const start = compileFunction(outputFiles[0].text, ['require', '__dirname', 'GRAPHIT_SOURCE_ROOT', 'setInterval'])
const waitForWorker = (t, check) => t.waitFor(check, { timeout: 30_000 })

async function appServer() {
  const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  const send = packet => console.log(JSON.stringify(packet))
  const record = text => require('node:fs').appendFileSync('events', text + '\n')
  const threadId = String(process.pid)
  let turn = 0, turnId
  const event = (method, data, id) => send({ method, id, params: { threadId, turnId, ...data } })
  for await (const line of input) {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'config/read' || method === 'model/list') {
      const file = require('node:path').join(params.cwd ?? process.cwd(), 'catalog.json')
      const fs = require('node:fs')
      const { config = {}, models } = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {}
      const data = models?.[params.modelProvider ?? 'openai']
      if (method === 'config/read') send({ id, result: { config } })
      else if (data) send({ id, result: { data } })
      else send({ id, error: { message: 'Models unavailable' } })
    } else if (method === 'thread/start') {
      if (params.dynamicTools?.some(tool => tool.name === 'graphit_app_restart_ready')) record('restart tool')
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      const prompt = params.input[0].text
      if (params.input.slice(1).some(({ text }) => /restart checkbox|Graphit desktop app restart|graphit_app_restart_ready/i.test(text))) {
        record('restart instruction')
      }
      const task = params.outputSchema ? JSON.parse(prompt).currentNode : undefined
      const node = task?.id ?? 'chat'
      const steering = node === 'repeat' || prompt === 'Private repeat'
      record(node)
      turnId = String(++turn)
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      if (prompt === 'Private review' || prompt === 'Private failure') {
        const item = { type: 'webSearch', id: 'search' }
        const report = { id: 'report', type: 'agentMessage', phase: 'commentary' }
        event('item/started', { item })
        const workers = ['left', 'right'].map(threadId => ({ threadId, turnId: 'worker-' + turnId }))
        for (const worker of workers) {
          event('thread/started', { thread: { id: worker.threadId, parentThreadId: threadId, agentNickname: 'Ada' } })
          event('turn/started', { ...worker, turn: { id: worker.turnId, status: 'inProgress' } })
          event('item/started', { ...worker, item: report })
          event('item/agentMessage/delta', { ...worker, itemId: report.id, delta: 'Checking totals.' })
          event('item/completed', { ...worker, item: { id: 'reason', type: 'reasoning', summary: ['Private reasoning'] } })
        }
        if (prompt === 'Private failure') {
          event('turn/completed', { turn: { id: turnId, status: 'failed' } })
          continue
        }
        event('item/tool/requestUserInput', { questions: [{ id: 'field', question: 'Which invoice?' }] }, 'ask')
        await input.next()
        event('item/completed', { item })
        for (const worker of workers) {
          event('item/completed', { ...worker, item: { ...report, text: 'Totals checked.' } })
          event('turn/completed', { ...worker, turn: { id: worker.turnId, status: 'completed' } })
        }
      }
      if (prompt === 'Private proposal') {
        event('item/tool/call', {
          callId: 'proposal', tool: 'graphit_propose_canvas', arguments: {
            title: 'Proposed work', nodes: [{ id: 'task', title: 'Review', instruction: 'Restart Graphit.' }], edges: [],
          },
        }, 'proposal')
        const { result } = JSON.parse((await input.next()).value)
        record(result.success ? 'proposed' : 'proposal failed')
      }
      if (node === 'review' || node === 'verify') {
        event('item/tool/requestUserInput', {
          questions: [{ id: 'field', question: 'Private question', isSecret: true }],
        }, 'ask')
        const { result } = JSON.parse((await input.next()).value)
        record(result.answers.field.answers[0] === 'Private answer' ? 'answered' : 'unexpected answer')
      } else if (['stopped', 'failed'].includes(node) || steering) {
        event('item/tool/call', {
          callId: 'ready', tool: 'graphit_app_restart_ready', arguments: {},
        }, 'ready')
        const { result } = JSON.parse((await input.next()).value)
        record(result.success ? 'accepted' : 'rejected')
        if (node === 'stopped') continue
        if (steering) {
          const steer = JSON.parse((await input.next()).value)
          const message = steer.params.input[0].text
          if (steer.method !== 'turn/steer') throw new Error('Expected user steering')
          record(message.includes('restart Graphit') || message.includes('Restart Graphit') ? 'steered' : 'unexpected guidance')
          await new Promise(resolve => {
            const watcher = require('node:fs').watch('.', { persistent: false }, (_, file) => {
              if (file !== 'finish') return
              watcher.close()
              resolve()
            })
            send({ id: steer.id, result: { turnId } })
          })
        }
      }
      const status = node === 'failed' ? 'failed' : 'completed'
      const text = node === 'chat' ? 'Private reply' : JSON.stringify({ status, output: node + ' result', additions: [] })
      event('item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text } })
      event('turn/completed', { turn: { id: turnId, status: 'completed' } })
    } else send({ id, result: {} })
  }
}

function graph(first = 'edit') {
  const ids = first === 'edit' ? [first, 'verify'] : [first]
  return {
    title: first,
    nodes: ids.map((id, x) => ({
      id, title: id, instruction: id === 'edit' ? 'Update the notes.' : id,
      // A pre-removal canvas can still arrive from an older client.
      restartApp: id === first, x, y: 0,
    })),
    edges: ids.slice(1).map(target => ({ source: first, target })),
  }
}

async function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-desktop-continuity-')))
  const profile = join(root, 'profile')
  const workspace = join(root, 'project')
  const cleanup = []
  t.after(async () => {
    for (const close of cleanup) close()
    await rm(root, { recursive: true, force: true, maxRetries: 10 })
  })
  mkdirSync(profile)
  mkdirSync(workspace)
  writeFileSync(join(profile, 'workspace.json'), JSON.stringify({ workspace }))
  writeFileSync(join(workspace, 'app-server'), '(' + appServer.toString() + ')()')
  writeFileSync(join(workspace, 'events'), '')
  const events = () => readFileSync(join(workspace, 'events'), 'utf8').trim().split('\n')
  const canvasPath = id => join(profile, 'canvases', id, 'canvas.json')
  const saved = id => JSON.parse(readFileSync(canvasPath(id), 'utf8'))
  function checkPrivate() {
    for (const file of readdirSync(profile, { recursive: true, withFileTypes: true })) {
      if (file.isFile()) assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), 'utf8'), /Private /)
    }
  }

  const handlers = new Map()
  const app = Object.assign(new EventEmitter(), {
    commandLine: { getSwitchValue: name => name === 'user-data-dir' ? profile : '' },
    getVersion: () => require('../package.json').version,
    setPath() {}, getPath: () => profile, requestSingleInstanceLock: () => true, whenReady: async () => {},
    quit() { this.emit('before-quit'); this.emit('quit') },
  })
  cleanup.push(() => app.emit('before-quit'))
  const quit = t.mock.fn()
  app.on('quit', quit)
  const sender = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isCrashed: () => false, setWindowOpenHandler() {},
    session: {
      setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, async clearStorageData() {},
      protocol: { handle() {} }, webRequest: { onBeforeRequest() {} },
    },
    mainFrame: { isDestroyed: () => false, send() {} },
  })
  let window
  class BrowserWindow extends EventEmitter {
    constructor() { super(); window = this }
    webContents = sender
    isDestroyed() { return false }
    async loadFile(file) { sender.mainFrame.url = pathToFileURL(file).href }
  }
  const electron = {
    app, BrowserWindow,
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [join(root, 'other')] }) },
    protocol: { registerSchemesAsPrivileged() {} }, session: { defaultSession: sender.session },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, Menu: { setApplicationMenu() {} },
  }
  start(name => name === 'electron' ? electron : require(name), root, root, (...args) => {
    const timer = setInterval(...args)
    cleanup.push(() => clearInterval(timer))
    return timer
  })
  await t.waitFor(() => assert.ok(handlers.has('connect')))
  const request = (event, channel, ...args) => handlers.get(channel)(event, ...structuredClone(args))
  async function invoke(channel, ...args) {
    const reply = await request({ sender, senderFrame: sender.mainFrame }, channel, ...args)
    if (reply.error) throw new Error(reply.error)
    return structuredClone(reply.value)
  }
  async function connect() {
    sender.emit('did-navigate')
    const session = await invoke('connect')
    await invoke('connected')
    return session
  }
  const { projects: [{ id: project }] } = await connect()
  const { id } = await invoke('new-canvas', project)
  const answer = ({ id, attemptId }) =>
    invoke('answer-prompt', id, attemptId, { action: 'send', values: { field: 'Private answer' } })
  const chat = (message, legacyFlag) => invoke('send-chat', 'turn', 'chat', project, message,
    undefined, [], undefined, legacyFlag)
  function checkDesktop() {
    assert.equal(quit.mock.callCount(), 0)
    assert.equal(existsSync(join(profile, 'app-restart.json')), false)
    assert.equal(existsSync(join(profile, 'intermediate-builds')), false)
  }
  return { id, project, invoke, connect, answer, chat, events, saved, checkPrivate, checkDesktop, workspace,
    other: join(root, 'other'), window, request }
}

function catalog(folder, config, models) {
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  writeFileSync(join(folder, 'catalog.json'), JSON.stringify({ config, models }))
}

test('only the live Graphit window and its current main frame can save a canvas', async t => {
  const { id, invoke, window, request, saved } = await fixture(t)
  const sender = window.webContents
  const frame = sender.mainFrame
  const denied = (event = { sender, senderFrame: frame }) =>
    assert.rejects(request(event, 'save', graph('blocked'), id), /Unknown Graphit window/)
  await invoke('save', graph('original'), id)
  const before = saved(id)
  await denied({ sender: { ...sender }, senderFrame: frame })
  await denied({ sender, senderFrame: { ...frame } })
  const page = frame.url
  frame.url = 'about:blank'
  await denied()
  frame.url = page
  for (const [target, property] of [[sender, 'isCrashed'], [sender, 'isDestroyed'], [window, 'isDestroyed']]) {
    const check = t.mock.method(target, property, () => true)
    await denied()
    check.mock.restore()
  }
  assert.deepEqual(saved(id), before)
  assert.equal((await invoke('load')).canvases.find(doc => doc.id === id).graph.title, 'original')
})

test('Quick Chat retains turn, tool and same-name worker timing across reconnects and reused thread IDs', async t => {
  const { window, invoke, chat, connect, answer, checkPrivate } = await fixture(t)
  const progress = []
  window.webContents.mainFrame.send = (channel, event, chatId) => {
    if (channel === 'chat-progress' && chatId === 'chat') progress.push(event)
  }
  const before = Date.now()
  const reply = chat('Private review')
  await waitForWorker(t, async () => assert.ok((await invoke('connect')).live.prompts.length))
  const { chats, prompts } = (await connect()).live
  const [active] = chats[0].turns
  const [attempt] = active.usageAttempts
  assert.ok(before <= active.startedAt && active.startedAt <= attempt.startedAt)
  assert.equal(active.endedAt, undefined)
  assert.equal(progress.find(item => item.kind === 'timing').startedAt, active.startedAt)
  const workers = active.activity.filter(row => row.subagent?.lifecycle)
  const workerIds = workers.map(row => row.subagent.id)
  assert.equal(new Set(workerIds).size, 2)
  assert.ok(workers.every(row => row.subagent.name === 'Ada' && row.subagent.state === 'running'))
  assert.ok(workers.every(row => row.subagent.streaming))
  const notes = active.activity.filter(row => row.kind === 'commentary')
  assert.deepEqual(new Set(notes.map(row => row.subagent.id)), new Set(workerIds))
  assert.ok(notes.every(row => row.startedAt === undefined && row.endedAt === undefined))
  const tools = active.activity.filter(row => row.kind === 'tool')
  assert.ok(tools.some(row => !row.subagent))
  assert.ok(tools.every(row => row.startedAt >= attempt.startedAt && row.endedAt === undefined))
  await answer(prompts[0])
  assert.equal(await reply, 'Private reply')
  const [done] = (await connect()).live.chats[0].turns
  assert.equal(done.startedAt, active.startedAt)
  assert.equal(progress.find(item => item.kind === 'timing' && item.endedAt !== undefined).endedAt, done.endedAt)
  assert.ok(done.usageAttempts[0].endedAt <= done.endedAt && done.endedAt <= Date.now())
  assert.ok(done.activity.every(row => row.attemptId === attempt.attemptId))
  for (const tool of tools) {
    const row = done.activity.find(row => row.id === tool.id)
    assert.equal(row.startedAt, tool.startedAt)
    assert.ok(row.startedAt <= row.endedAt && row.endedAt <= done.endedAt)
    if (tool.subagent) {
      assert.equal(row.subagent.id, tool.subagent.id)
      assert.equal(row.subagent.state, 'completed')
      assert.ok(!row.subagent.streaming)
    }
  }

  await assert.rejects(chat('Private failure'), /failed/)
  const [previous, failed] = (await connect()).live.chats[0].turns
  assert.deepEqual(previous, done)
  assert.ok(done.endedAt <= failed.startedAt && failed.startedAt <= failed.endedAt)
  assert.notEqual(failed.usageAttempts[0].attemptId, attempt.attemptId)
  const stopped = failed.activity.filter(row => row.kind === 'tool')
  assert.equal(stopped.length, tools.length)
  for (const row of stopped) {
    assert.equal(row.attemptId, failed.usageAttempts[0].attemptId)
    assert.ok(!done.activity.some(prior => prior.id === row.id))
    assert.ok(row.startedAt <= row.endedAt && row.endedAt <= failed.usageAttempts[0].endedAt)
    if (row.subagent) {
      assert.ok(!workerIds.includes(row.subagent.id))
      assert.equal(row.subagent.state, 'stopped')
      assert.ok(!row.subagent.streaming)
    }
  }
  assert.doesNotMatch(JSON.stringify([progress, done.activity, failed.activity]), /Private reasoning|Private answer/)
  await invoke('close-chat', 'chat')
  checkPrivate()
})

test('Quick Chat queues updates until the renderer is ready and finishes each turn on the event stream', async t => {
  const { window, request, invoke, chat, project } = await fixture(t)
  const sender = window.webContents
  const stale = { sender, senderFrame: sender.mainFrame }
  const deliveries = []
  sender.mainFrame = { ...sender.mainFrame, send: (...event) => deliveries.push(event) }
  sender.emit('did-navigate')
  assert.deepEqual((await invoke('connect')).live.chats, [])
  assert.equal(await chat('Private message'), 'Private reply')
  await assert.rejects(request(stale, 'connected'), /Unknown Graphit window/)
  assert.deepEqual(deliveries, [])
  await invoke('connected')
  assert.ok(deliveries.some(([channel, , id]) => channel === 'chat-progress' && id === 'chat'))
  assert.deepEqual(deliveries.slice(-2), [
    ['chat-ended', 'chat', 'completed', 'Private reply'], ['chat-finished-turn'],
  ])
  deliveries.length = 0
  await invoke('connected')
  await assert.rejects(request(stale, 'send-chat', 'stale', 'chat', project, ' '), /Unknown Graphit window/)
  const current = { sender, senderFrame: sender.mainFrame }
  const reply = await request(current, 'send-chat', 'empty', 'chat', project, ' ')
  assert.equal(reply.error, 'Enter a chat message.')
  assert.deepEqual(deliveries, [['chat-finished-empty']])
  await invoke('close-chat', 'chat')
})

test('a background canvas uses its own project’s agent model and falls back to its saved model on retry', async t => {
  const { id, project, invoke, saved, other } = await fixture(t)
  const task = graph('task')
  task.nodes[0].agentCreated = true
  await invoke('save', { ...task, modelSettings: { model: 'base' } }, id)
  await invoke('set-model-preference', project, 'lastCanvas')
  await invoke('set-model-preference', project, 'agentNode', { model: 'agent' })
  mkdirSync(other)
  const opened = await invoke('choose-workspace')
  const foreground = await invoke('new-canvas', opened.project.id)
  assert.equal((await invoke('load')).activeId, foreground.id)
  await invoke('set-model-preference', opened.project.id, 'agentNode', { model: 'other' })

  await invoke('run', saved(id).graph, id, 'run')
  await invoke('set-model-preference', project, 'agentNode')
  await invoke('run', saved(id).graph, id, { retry: 'task' })
  assert.deepEqual(saved(id).usageAttempts.map(({ status, model }) => [status, model]), [
    ['completed', 'agent'], ['completed', 'base'],
  ])
})

test('changing the agent default during a run keeps the prompt live and uses the new model on Retry after Stop', async t => {
  const { id, project, invoke, saved, connect, answer } = await fixture(t)
  const canvas = {
    title: 'Review', modelSettings: { model: 'canvas' },
    nodes: [
      { id: 'start', title: 'Start', instruction: 'Read notes.', x: 0, y: 0, modelSettings: { model: 'pinned' } },
      { id: 'task', title: 'Draft', instruction: 'Write a draft.', x: 1, y: 0, agentCreated: true },
      { id: 'review', title: 'Review', instruction: 'Review the draft.', x: 2, y: 0 },
    ],
    edges: [{ source: 'start', target: 'task' }, { source: 'task', target: 'review' }],
  }
  await invoke('set-model-preference', project, 'agentNode', { model: 'original' })
  const request = invoke('run', canvas, id, 'run')
  await waitForWorker(t, () => assert.equal(saved(id).run?.pendingDecisions.length, 1))
  const active = saved(id)
  await invoke('set-model-preference', project, 'agentNode', { model: 'updated' })
  assert.deepEqual(saved(id).progress, active.progress)
  assert.deepEqual(saved(id).run.pendingDecisions, active.run.pendingDecisions)
  assert.equal((await connect()).live.prompts[0].nodeId, 'review')
  await invoke('stop', id)
  await request
  const stopped = saved(id)
  assert.equal(stopped.run.status, 'stopped')

  await invoke('run', stopped.graph, id, { retry: 'task' })
  const retried = saved(id)
  assert.deepEqual(retried.progress.map(p => p.nodeId), ['start', 'task'])
  assert.deepEqual(retried.progress[0], active.progress[0])
  const resume = invoke('run', retried.graph, id, 'resume')
  await waitForWorker(t, () => assert.equal(saved(id).run.pendingDecisions.length, 1))
  await answer((await connect()).live.prompts[0])
  await resume
  const completed = saved(id)
  assert.equal(completed.run.status, 'completed')
  assert.deepEqual(completed.progress.map(p => p.output), ['start result', 'task result', 'review result'])
  assert.deepEqual(completed.usageAttempts.map(({ nodeId, model, status }) => [nodeId, model, status]), [
    ['start', 'pinned', 'completed'], ['task', 'original', 'completed'], ['review', 'canvas', 'stopped'],
    ['task', 'updated', 'completed'], ['review', 'canvas', 'completed'],
  ])
})

test('a new canvas checks the destination Codex provider, model and options before reusing a saved choice', async t => {
  const { id, project, invoke, saved, workspace, other } = await fixture(t)
  const settings = { model: 'base', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'standard' }
  const model = { model: 'base', supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
    serviceTiers: [{ id: 'priority', name: 'Fast' }], availableAccessPrograms: { cyber: ['standard'] } }
  const config = { openai_base_url: 'https://example.com/original' }
  catalog(workspace, config, { openai: [model] })
  catalog(other, config, { openai: [model] })
  await invoke('save', { ...saved(id).graph, modelSettings: settings }, id)
  await invoke('set-model-preference', project, 'quickChat', { model: 'chat' })
  const opened = await invoke('choose-workspace')
  const first = await invoke('new-canvas', opened.project.id)
  assert.deepEqual(first.graph.modelSettings, settings)
  const create = async () => (await invoke('new-canvas', opened.project.id)).graph.modelSettings
  catalog(other, { openai_base_url: 'https://example.com/different' }, { openai: [model] })
  assert.equal(await create(), undefined)
  catalog(other, { model_provider: 'different' }, { different: [model] })
  assert.equal(await create(), undefined)
  for (const change of [{ model: 'other' }, { supportedReasoningEfforts: [] }, { serviceTiers: [] },
    { availableAccessPrograms: null }]) {
    catalog(other, config, { openai: [{ ...model, ...change }] })
    assert.equal(await create(), undefined)
  }
  catalog(other, config, { openai: [model] })
  assert.deepEqual(await create(), settings)
  assert.deepEqual(saved(first.id).graph.modelSettings, settings)
})

test('a named provider can cross projects with different defaults only if its route matches', async t => {
  const { project, invoke, workspace, other, checkPrivate } = await fixture(t)
  const settings = { provider: 'team', model: 'base' }
  const team = { base_url: 'https://example.com/team', experimental_bearer_token: 'Private credential' }
  const models = { team: [{ model: 'base' }] }
  catalog(workspace, { model_provider: 'one', model_providers: { team } }, models)
  const destination = { model_provider: 'two', model_providers: { team } }
  catalog(other, destination, models)
  await invoke('set-model-preference', project, 'lastCanvas', settings)
  const opened = await invoke('choose-workspace')
  const create = async () => (await invoke('new-canvas', opened.project.id)).graph.modelSettings
  assert.deepEqual(await create(), settings)
  for (const change of [{ base_url: 'https://example.com/different' }, { experimental_bearer_token: 'Private other' }]) {
    catalog(other, { ...destination, model_providers: { team: { ...team, ...change } } }, models)
    assert.equal(await create(), undefined)
  }
  catalog(other, destination, { two: models.team })
  assert.equal(await create(), undefined)
  assert.doesNotMatch(JSON.stringify(await invoke('load')), /Private /)
  checkPrivate()
})

test('first canvases and proposals reuse an available managed provider by ID only', async t => {
  const { project, invoke, chat, other } = await fixture(t)
  mkdirSync(other)
  const [provider] = await invoke('save-provider', { name: 'Team', baseUrl: 'https://example.com/team' })
  await invoke('save-provider', { name: 'Other', baseUrl: 'https://example.com/other' })
  let available = true
  t.mock.method(globalThis, 'fetch', async url => Response.json({
    data: available || url !== provider.baseUrl + '/models' ? [{ id: 'base' }] : [],
  }))
  const settings = { provider: provider.id, model: 'base' }
  await invoke('set-model-preference', project, 'lastCanvas', settings)
  const opened = await invoke('choose-workspace')
  assert.deepEqual((await invoke('new-canvas', opened.project.id)).graph.modelSettings, settings)
  await invoke('propose-follow-up', project, 'Review the result.', { source: 'Result', quote: 'Check' })
  await chat('Private proposal')
  const proposals = (await invoke('load')).canvases.filter(doc => doc.graph.nodes.some(node => node.pending))
  assert.deepEqual(proposals.map(doc => doc.graph.modelSettings), [settings, settings])
  available = false
  assert.equal((await invoke('new-canvas', opened.project.id)).graph.modelSettings, undefined)
  await invoke('delete-provider', provider.id)
  assert.equal((await invoke('new-canvas', opened.project.id)).graph.modelSettings, undefined)
})

test('a legacy checkbox never delays a child for another canvas’s question or an open chat', async t => {
  const { id, project, invoke, connect, answer, events, saved, checkPrivate, checkDesktop } = await fixture(t)
  const peer = await invoke('new-canvas', project)
  await invoke('open-chat', 'chat', project)
  const review = invoke('run', graph('review'), peer.id, 'run')
  await waitForWorker(t, () => assert.equal(saved(peer.id).run?.pendingDecisions.length, 1))
  const request = invoke('run', graph(), id, 'run')
  await waitForWorker(t, () => assert.equal(saved(id).run?.pendingDecisions.length, 1))
  const { run } = saved(id)
  const { live } = await connect()
  assert.deepEqual(live.chats[0].turns, [])
  assert.deepEqual((await connect()).live.prompts, live.prompts)
  assert.deepEqual(events(), ['review', 'edit', 'verify'])
  checkPrivate()
  await answer(live.prompts.find(p => p.nodeId === 'verify'))
  await request
  assert.equal(saved(id).run.status, 'completed')
  assert.equal(saved(id).run.dispatchId, run.dispatchId)
  assert.equal(saved(id).run.appRestarts, undefined)
  assert.deepEqual(saved(id).progress.map(p => p.output), ['edit result', 'verify result'])
  assert.equal(saved(peer.id).run.pendingDecisions.length, 1)
  await answer(live.prompts.find(p => p.canvasId === peer.id))
  await review
  assert.equal(saved(peer.id).run.status, 'completed')
  await invoke('close-chat', 'chat')
  assert.deepEqual(events(), ['review', 'edit', 'verify', 'answered', 'answered'])
  checkPrivate()
  checkDesktop()
})

test('Stop and Resume preserve the completed parent without waiting for Quick Chat to close', async t => {
  const { id, chat, connect, invoke, saved, events, answer, checkPrivate, checkDesktop } = await fixture(t)
  assert.equal(await chat('Private message', true), 'Private reply')
  const request = invoke('run', graph(), id, 'run')
  await waitForWorker(t, () => assert.equal(saved(id).run?.pendingDecisions.length, 1))
  assert.equal((await connect()).live.chats[0].turns[0].reply, 'Private reply')
  await invoke('stop', id)
  await request
  const stopped = saved(id)
  assert.equal(stopped.run.status, 'stopped')
  assert.deepEqual(events(), ['chat', 'edit', 'verify'])
  const resume = invoke('run', stopped.graph, id, 'resume')
  await waitForWorker(t, async () => assert.equal((await connect()).live.prompts.length, 1))
  await answer((await connect()).live.prompts[0])
  await resume
  assert.equal(saved(id).run.id, stopped.run.id)
  assert.equal(saved(id).run.status, 'completed')
  assert.deepEqual(events(), ['chat', 'edit', 'verify', 'verify', 'answered'])
  await invoke('close-chat', 'chat')
  checkPrivate()
  checkDesktop()
})

test('Quick Chat ignores the retired argument and keeps the transcript private until close', async t => {
  const { chat, invoke, connect, events, checkPrivate, checkDesktop } = await fixture(t)
  assert.equal(await chat('Private request', true), 'Private reply')
  const [chatState] = (await connect()).live.chats
  assert.equal(chatState.submitted.restartApp, undefined)
  assert.equal(chatState.turns[0].restart, undefined)
  assert.equal(await chat('Restart Graphit.', true), 'Private reply')
  await invoke('close-chat', 'chat')
  assert.deepEqual((await connect()).live.chats, [])
  assert.deepEqual(events(), ['chat', 'chat'])
  checkPrivate()
  checkDesktop()
})

test('accepting a proposed task preserves its instruction without requesting a desktop build', async t => {
  const { chat, invoke, events, saved, checkDesktop } = await fixture(t)
  await chat('Private proposal')
  assert.deepEqual(events(), ['chat', 'proposed'])
  await invoke('close-chat', 'chat')
  const { id } = (await invoke('load')).canvases.find(doc => doc.graph.title === 'Proposed work')
  const { graph } = await invoke('review-canvas', id, 'accept')
  assert.equal(graph.nodes[0].instruction, 'Restart Graphit.')
  assert.equal(graph.nodes[0].restartApp, undefined)
  await invoke('run', graph, id, 'run')
  assert.equal(saved(id).run.status, 'completed')
  assert.equal(saved(id).run.appRestarts, undefined)
  checkDesktop()
})

for (const status of ['stopped', 'failed']) {
  test('a ' + status + ' attempt rejects the retired readiness tool', async t => {
    const { id, invoke, saved, checkDesktop, events } = await fixture(t)
    const request = invoke('run', graph(status), id, 'run')
    await waitForWorker(t, () => assert.deepEqual(events(), [status, 'rejected']))
    if (status === 'stopped') await invoke('stop', id)
    await request
    assert.equal(saved(id).run.status, status)
    assert.equal(saved(id).progress[0].status, status)
    checkDesktop()
  })
}

for (const task of ['repeat', 'chat']) {
  const target = task === 'chat' ? 'Quick Chat' : 'node'
  test(target + ' steering still works without a desktop restart tool or instruction', async t => {
    const { id, invoke, chat, connect, events, workspace, checkDesktop, checkPrivate } = await fixture(t)
    const request = task === 'chat' ? chat('Private repeat', true) : invoke('run', graph(task), id, 'run')
    const before = [task, 'rejected']
    await waitForWorker(t, () => assert.deepEqual(events(), before))
    const [{ steerId }] = (await connect()).live.steers
    await invoke('steer', steerId, 'Restart Graphit.', [])
    assert.deepEqual(events(), [...before, 'steered'])
    writeFileSync(join(workspace, 'finish'), '')
    await request
    if (task === 'chat') await invoke('close-chat', 'chat')
    checkPrivate()
    checkDesktop()
  })
}
