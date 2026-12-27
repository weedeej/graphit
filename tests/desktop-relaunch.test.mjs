// node tests/desktop-relaunch.test.mjs
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'

// Run the desktop entry point in memory. Only Electron and Codex are substitutes.
const require = createRequire(import.meta.url)
const { outputFiles } = await build({
  entryPoints: ['src/main.ts'], bundle: true, write: false, platform: 'node', external: ['electron'],
  define: { 'process.env.GRAPHIT_CODEX': 'process.execPath' },
})
const start = compileFunction(outputFiles[0].text, ['require', '__dirname', 'GRAPHIT_SOURCE_ROOT', 'setInterval'])
const waitForWorker = (t, check) => t.waitFor(check, { timeout: 30_000 })

async function appServer() {
  const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  const send = packet => console.log(JSON.stringify(packet))
  const record = text => require('node:fs').appendFileSync('events', text + '\n')
  const threadId = String(process.pid)
  const turnId = 'turn'
  const event = (method, data, id) => send({ method, id, params: { threadId, turnId, ...data } })
  for await (const line of input) {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'thread/start') {
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      const prompt = params.input[0].text
      const task = params.outputSchema ? JSON.parse(prompt).currentNode : undefined
      const node = task?.id ?? 'chat'
      const instruction = task?.instruction ?? prompt
      const conditionMet = instruction === 'If needed, restart Graphit.'
      const repeat = node === 'repeat' || prompt === 'Private repeat' || conditionMet
      record(node)
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      if (node === 'review' || node === 'verify') {
        event('item/tool/requestUserInput', {
          questions: [{ id: 'field', question: 'Private question', isSecret: true }],
        }, 'ask')
        const { result } = JSON.parse((await input.next()).value)
        record(result.answers.field.answers[0] === 'Private answer' ? 'answered' : 'unexpected answer')
      } else if (node !== 'chat' || prompt === 'Private request' || repeat) {
        event('item/tool/call', {
          callId: 'ready', tool: 'graphit_app_restart_ready', arguments: { conditionMet },
        }, 'ready')
        const { result } = JSON.parse((await input.next()).value)
        record(result.success ? 'accepted' : 'rejected')
        if (node === 'stopped') continue
        if (node === 'withdraw' || repeat) {
          const steer = JSON.parse((await input.next()).value)
          const message = steer.params.input[0].text
          if (steer.method !== 'turn/steer') throw new Error('Expected user steering')
          if (message.includes('Do not restart Graphit.')) record('withdrawn')
          else if (message.includes(conditionMet ? instruction : 'Restart Graphit.') && message.includes('"state":"pending"') &&
              !message.includes('graphit_app_restart_ready(')) record('pending')
          else record('unexpected guidance')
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

function graph(first = 'restart') {
  const ids = first === 'review' ? [first] : [first, 'verify']
  return {
    title: first,
    nodes: ids.map((id, x) => ({
      id, title: id, instruction: id === 'restart' ? 'Restart Graphit and continue.' : id,
      restartApp: ['failed', 'stopped', 'withdraw', 'repeat'].includes(id) ? true : undefined, x, y: 0,
    })),
    edges: ids.slice(1).map(target => ({ source: first, target })),
  }
}

async function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-desktop-relaunch-')))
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

  async function launch(args = []) {
    const handlers = new Map()
    const relaunches = []
    const app = Object.assign(new EventEmitter(), {
      commandLine: { getSwitchValue: name => name === 'user-data-dir' ? profile :
        args.find(arg => arg.startsWith('--' + name + '='))?.slice(name.length + 3) ?? '' },
      setPath() {}, getPath: () => profile, requestSingleInstanceLock: () => true, whenReady: async () => {},
      relaunch: options => relaunches.push(options.args),
      quit() { this.emit('before-quit'); this.emit('quit') },
    })
    cleanup.push(() => app.emit('before-quit'))
    const quit = t.mock.fn()
    app.on('quit', quit)
    const sender = Object.assign(new EventEmitter(), {
      isDestroyed: () => false, isCrashed: () => false, setWindowOpenHandler() {},
      session: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} },
      mainFrame: { isDestroyed: () => false, send() {} },
    })
    class BrowserWindow extends EventEmitter {
      webContents = sender
      isDestroyed() { return false }
      async loadFile(file) { sender.mainFrame.url = pathToFileURL(file).href }
    }
    const electron = { app, BrowserWindow, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
      Menu: { setApplicationMenu() {} } }
    start(name => name === 'electron' ? electron : require(name), root, root, (...args) => {
      const timer = setInterval(...args)
      cleanup.push(() => clearInterval(timer))
      return timer
    })
    await Promise.resolve()
    async function invoke(channel, ...args) {
      const reply = await handlers.get(channel)({ sender, senderFrame: sender.mainFrame }, ...structuredClone(args))
      if (reply.error) throw new Error(reply.error)
      return structuredClone(reply.value)
    }
    async function connect() {
      sender.emit('did-navigate')
      const session = await invoke('connect')
      await invoke('connected')
      return session
    }
    const { activeId: id, projects: [{ id: project }] } = await connect()
    const answer = ({ id, attemptId }) =>
      invoke('answer-prompt', id, attemptId, { action: 'send', values: { field: 'Private answer' } })
    const chat = (message, restart) => invoke('send-chat', 'turn', 'chat', project, message,
      undefined, [], undefined, undefined, undefined, undefined, restart)
    return { app, id, project, invoke, connect, answer, chat, relaunches, quit }
  }
  return { ...await launch(), launch, events, saved, checkPrivate, canvasPath, workspace }
}

test('a restart waits for another canvas’s decision and reconnects never replay either worker', async t => {
  const { id, project, invoke, connect, answer, launch, events, saved, checkPrivate, relaunches, quit } = await fixture(t)
  const peer = await invoke('new-canvas', project)
  const review = invoke('run', graph('review'), peer.id, 'run')
  await waitForWorker(t, () => assert.equal(saved(peer.id).run?.pendingDecisions.length, 1))
  const request = invoke('run', graph(), id, 'run')
  await waitForWorker(t, () => assert.equal(saved(id).progress[0]?.status, 'completed'))
  const { run } = saved(id)
  const [prompt] = (await connect()).live.prompts
  assert.equal(prompt.canvasId, peer.id)
  assert.deepEqual((await connect()).live.prompts, [prompt])
  assert.deepEqual(events(), ['review', 'restart', 'accepted'])
  assert.deepEqual(relaunches, [])
  assert.equal(quit.mock.callCount(), 0)
  checkPrivate()
  await answer(prompt)
  await Promise.all([review, request])
  assert.equal(saved(peer.id).run.status, 'completed')
  assert.equal(saved(id).run.appRestarts[0].state, 'consumed')
  assert.equal(relaunches.length, 1)
  assert.equal(quit.mock.callCount(), 1)
  checkPrivate()

  const resumed = await launch(relaunches[0])
  await waitForWorker(t, () => assert.equal(saved(id).run.pendingDecisions.length, 1))
  const [verify] = (await resumed.connect()).live.prompts
  assert.equal(verify.nodeId, 'verify')
  assert.deepEqual((await resumed.connect()).live.prompts, [verify])
  assert.equal(saved(id).run.id, run.id)
  assert.notEqual(saved(id).run.dispatchId, run.dispatchId)
  await resumed.answer(verify)
  await waitForWorker(t, () => assert.equal(saved(id).run.status, 'completed'))
  assert.deepEqual(events(), ['review', 'restart', 'accepted', 'answered', 'verify', 'answered'])
  assert.deepEqual(resumed.relaunches, [])
  checkPrivate()
})

test('concurrent canvas requests share a single desktop relaunch', async t => {
  const { id, project, invoke, saved, relaunches, quit } = await fixture(t)
  const peer = await invoke('new-canvas', project)
  const ids = [id, peer.id]
  await Promise.all(ids.map(canvas => invoke('run', graph(), canvas, 'run')))
  assert.equal(relaunches.length, 1)
  assert.equal(quit.mock.callCount(), 1)
  for (const canvas of ids) {
    const { run, progress } = saved(canvas)
    assert.equal(run.appRestarts[0].state, 'consumed')
    assert.deepEqual(progress.map(p => p.output), ['restart result'])
  }
})

test('Stop cancels a checkpointed restart waiting for an open Quick Chat', async t => {
  const { id, chat, connect, invoke, saved, relaunches, events, checkPrivate } = await fixture(t)
  assert.equal(await chat('Private message'), 'Private reply')
  const request = invoke('run', graph(), id, 'run')
  await waitForWorker(t, () => assert.equal(saved(id).progress[0]?.status, 'completed'))
  assert.equal((await connect()).live.chats[0].turns[0].reply, 'Private reply')
  assert.deepEqual(relaunches, [])
  await invoke('stop', id)
  await invoke('close-chat', 'chat')
  await request
  assert.equal(saved(id).run.status, 'stopped')
  assert.deepEqual(events(), ['chat', 'restart', 'accepted'])
  assert.deepEqual(relaunches, [])
  checkPrivate()
})

test('a newly opened Quick Chat blocks relaunch before its first message', async t => {
  const { id, invoke, project, connect, saved, relaunches } = await fixture(t)
  await invoke('open-chat', 'chat', project)
  const request = invoke('run', graph(), id, 'run')
  await waitForWorker(t, () => assert.equal(saved(id).progress[0]?.status, 'completed'))
  assert.deepEqual((await connect()).live.chats[0].turns, [])
  assert.deepEqual(relaunches, [])
  await invoke('close-chat', 'chat')
  await request
  assert.equal(relaunches.length, 1)
})

test('a Quick Chat restart waits for Close chat and leaves no transcript on disk', async t => {
  const { chat, invoke, connect, relaunches, events, checkPrivate, quit } = await fixture(t)
  assert.equal(await chat('Private request', true), 'Private reply')
  assert.equal((await connect()).live.chats[0].turns[0].restart.pending, true)
  assert.deepEqual(events(), ['chat', 'accepted'])
  assert.deepEqual(relaunches, [])
  checkPrivate()
  await invoke('close-chat', 'chat')
  assert.equal(relaunches.length, 1)
  assert.equal(quit.mock.callCount(), 1)
  checkPrivate()
})

test('a confirmed Quick Chat withdrawal remains visible on reconnect and prevents relaunch', async t => {
  const { chat, invoke, connect, events, workspace, relaunches, checkPrivate } = await fixture(t)
  const request = chat('Private repeat', true)
  await waitForWorker(t, () => assert.deepEqual(events(), ['chat', 'accepted']))
  const { live } = await connect()
  assert.equal(live.chats[0].turns[0].restart.pending, true)
  await invoke('steer', live.steers[0].steerId, 'Do not restart Graphit.', [])
  const withdrawn = (await connect()).live.chats[0]
  assert.deepEqual(withdrawn.turns[0].restart, { steering: 'cancelled', pending: false })
  assert.equal(withdrawn.submitted.restartApp, true)
  writeFileSync(join(workspace, 'finish'), '')
  await request
  await invoke('close-chat', 'chat')
  assert.deepEqual(relaunches, [])
  checkPrivate()
})

test('a later Quick Chat message can withdraw an accepted restart before close', async t => {
  const { chat, invoke, relaunches, events, checkPrivate, quit } = await fixture(t)
  await chat('Private request', true)
  await chat('Do not restart Graphit.')
  assert.deepEqual(events(), ['chat', 'accepted', 'chat'])
  await invoke('close-chat', 'chat')
  assert.deepEqual(relaunches, [])
  assert.equal(quit.mock.callCount(), 0)
  checkPrivate()
})

for (const status of ['stopped', 'failed']) {
  test('a ' + status + ' attempt cannot relaunch after accepted readiness', async t => {
    const { id, invoke, saved, relaunches, quit, events } = await fixture(t)
    const request = invoke('run', graph(status), id, 'run')
    await waitForWorker(t, () => assert.deepEqual(events(), [status, 'accepted']))
    if (status === 'stopped') await invoke('stop', id)
    await request
    assert.equal(saved(id).run.status, status)
    assert.equal(saved(id).progress[0].status, status)
    assert.deepEqual(events(), [status, 'accepted'])
    assert.deepEqual(relaunches, [])
    assert.equal(quit.mock.callCount(), 0)
  })
}

for (const [task, conditional] of [['repeat'], ['chat'], ['repeat', true], ['chat', true]]) {
  const target = task === 'chat' ? 'Quick Chat' : 'a node'
  const kind = conditional ? 'conditional restart' : 'restart'
  test('repeating an accepted ' + kind + ' keeps one pending request in ' + target, async t => {
    const { id, invoke, chat, connect, events, workspace, relaunches, quit, checkPrivate } = await fixture(t)
    const message = conditional ? 'If needed, restart Graphit.' : 'Restart Graphit.'
    const canvas = graph(task)
    if (conditional) canvas.nodes[0] = { ...canvas.nodes[0], instruction: message, restartApp: undefined }
    const request = task === 'chat' ? (conditional ? chat(message) : chat('Private repeat', true))
      : invoke('run', canvas, id, 'run')
    await waitForWorker(t, () => assert.deepEqual(events(), [task, 'accepted']))
    const [{ steerId }] = (await connect()).live.steers
    await invoke('steer', steerId, message, [])
    assert.deepEqual(events(), [task, 'accepted', 'pending'])
    assert.deepEqual(relaunches, [])
    writeFileSync(join(workspace, 'finish'), '')
    await request
    if (task === 'chat') await invoke('close-chat', 'chat')
    assert.equal(relaunches.length, 1)
    assert.equal(quit.mock.callCount(), 1)
    checkPrivate()
  })
}

async function resumeAfterFailure(t, { id, invoke, connect, answer, saved, events, quit }) {
  assert.equal(quit.mock.callCount(), 0)
  assert.equal(saved(id).run.status, 'interrupted')
  const before = events()
  const resume = invoke('run', saved(id).graph, id, 'resume')
  await waitForWorker(t, () => assert.equal(saved(id).run.pendingDecisions.length, 1))
  await answer((await connect()).live.prompts[0])
  await resume
  assert.equal(saved(id).run.status, 'completed')
  assert.deepEqual(events(), [...before, 'verify', 'answered'])
}

test('a confirmed withdrawal still blocks relaunch when saving the steering fails', async t => {
  const desktop = await fixture(t)
  const { id, invoke, connect, saved, events, canvasPath, workspace, relaunches } = desktop
  const request = invoke('run', graph('withdraw'), id, 'run')
  await waitForWorker(t, () => assert.deepEqual(events(), ['withdraw', 'accepted']))
  const [{ steerId }] = (await connect()).live.steers
  // Block just this save, then restore the original checkpoint before the worker returns.
  const path = canvasPath(id)
  renameSync(path, path + '.bak')
  mkdirSync(path)
  try {
    await assert.rejects(invoke('steer', steerId, 'Do not restart Graphit.', []))
    assert.deepEqual(events(), ['withdraw', 'accepted', 'withdrawn'])
  } finally {
    rmdirSync(path)
    renameSync(path + '.bak', path)
    writeFileSync(join(workspace, 'finish'), '')
  }
  await assert.rejects(request, /restart/i)
  assert.deepEqual(saved(id).progress.map(p => p.output), ['withdraw result'])
  assert.deepEqual(relaunches, [])
  await resumeAfterFailure(t, desktop)
})

test('a failed relaunch leaves the desktop open for manual Resume without replaying completed work', async t => {
  const desktop = await fixture(t)
  const { app, id, invoke, events } = desktop
  app.relaunch = () => { throw new Error('Could not start replacement') }
  await assert.rejects(invoke('run', graph(), id, 'run'), /Could not start replacement/)
  assert.deepEqual(events(), ['restart', 'accepted'])
  const [record] = (await invoke('load')).canvases.find(canvas => canvas.id === id).run.appRestarts
  assert.equal(record.state, 'consumed')
  assert.equal(record.relaunchFailed, true)
  await resumeAfterFailure(t, desktop)
})
