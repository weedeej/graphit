// node tests/desktop-relaunch.test.mjs
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'

// Run the desktop entry point in memory. Substitute Electron, Codex and the desktop build/launch boundary.
const require = createRequire(import.meta.url)
const { outputFiles } = await build({
  entryPoints: ['src/main.ts'], bundle: true, write: false, platform: 'node',
  external: ['electron', './desktop-builds', './desktop-restart'],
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
    if (method === 'thread/start') {
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      const prompt = params.input[0].text
      const task = params.outputSchema ? JSON.parse(prompt).currentNode : undefined
      const node = task?.id ?? 'chat'
      const steering = node === 'repeat' || prompt === 'Private repeat'
      record(node)
      turnId = String(++turn)
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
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

function graph(first = 'restart') {
  const ids = first === 'restart' ? [first, 'verify'] : [first]
  return {
    title: first,
    nodes: ids.map((id, x) => ({
      id, title: id, instruction: id === 'restart' ? 'Update the notes.' : id,
      restartApp: ['restart', 'failed', 'stopped', 'repeat'].includes(id) ? true : undefined, x, y: 0,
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

  const target = { path: join(root, 'replacement', 'Graphit.exe'), proof: 'verified build' }
  async function launch({ token, build } = {}) {
    const handlers = new Map()
    const relaunches = [], errors = [], builds = []
    const desktop = {
      desktopBuilds() {},
      async prepareDesktop(source, userData, signal) {
        assert.equal(source, root)
        assert.equal(userData, profile)
        signal.throwIfAborted()
        builds.push(target)
        return target
      },
      async launchDesktop(next, userData, token, signal) {
        signal.throwIfAborted()
        assert.deepEqual(next, target)
        assert.equal(userData, profile)
        assert.ok(token)
        relaunches.push({ token, build: next })
      },
      confirmDesktop() { if (build) return Promise.resolve(build) },
    }
    const app = Object.assign(new EventEmitter(), {
      commandLine: { getSwitchValue: name =>
        name === 'user-data-dir' ? profile : name === 'graphit-restart' ? token ?? '' : '' },
      setPath() {}, getPath: () => profile, requestSingleInstanceLock: () => true, whenReady: async () => {},
      releaseSingleInstanceLock() {},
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
    class BrowserWindow extends EventEmitter {
      webContents = sender
      isDestroyed() { return false }
      async loadFile(file) { sender.mainFrame.url = pathToFileURL(file).href }
    }
    const electron = {
      app, BrowserWindow, dialog: { showErrorBox: (...args) => errors.push(args) },
      protocol: { registerSchemesAsPrivileged() {} }, session: { defaultSession: sender.session },
      ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, Menu: { setApplicationMenu() {} },
    }
    start(name => name === 'electron' ? electron :
      name === './desktop-builds' || name === './desktop-restart' ? desktop : require(name), root, root, (...args) => {
      const timer = setInterval(...args)
      cleanup.push(() => clearInterval(timer))
      return timer
    })
    await t.waitFor(() => assert.ok(handlers.has('connect')))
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
      undefined, [], undefined, restart)
    return { id, project, invoke, connect, answer, chat, relaunches, quit, desktop, builds, errors }
  }
  return { ...await launch(), launch, events, saved, checkPrivate, workspace }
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
  assert.deepEqual(events(), ['review', 'restart'])
  assert.deepEqual(relaunches, [])
  assert.equal(quit.mock.callCount(), 0)
  checkPrivate()
  await answer(prompt)
  await Promise.all([review, request])
  assert.equal(saved(peer.id).run.status, 'completed')
  assert.equal(saved(id).run.appRestarts[0].state, 'pending')
  assert.equal(relaunches.length, 1)
  assert.equal(quit.mock.callCount(), 1)
  checkPrivate()

  const resumed = await launch(relaunches[0])
  await waitForWorker(t, () => assert.equal(saved(id).run.pendingDecisions.length, 1))
  const [verify] = (await resumed.connect()).live.prompts
  assert.equal(verify.nodeId, 'verify')
  assert.deepEqual((await resumed.connect()).live.prompts, [verify])
  assert.equal(saved(id).run.id, run.id)
  assert.equal(saved(id).run.appRestarts[0].state, 'consumed')
  assert.notEqual(saved(id).run.dispatchId, run.dispatchId)
  await resumed.answer(verify)
  await waitForWorker(t, () => assert.equal(saved(id).run.status, 'completed'))
  assert.deepEqual(events(), ['review', 'restart', 'answered', 'verify', 'answered'])
  assert.deepEqual(resumed.relaunches, [])
  checkPrivate()
})

test('concurrent canvas requests share a single desktop relaunch', async t => {
  const { id, project, invoke, saved, relaunches, quit, launch } = await fixture(t)
  const peer = await invoke('new-canvas', project)
  const ids = [id, peer.id]
  await Promise.all(ids.map(canvas => invoke('run', graph(), canvas, 'run')))
  assert.equal(relaunches.length, 1)
  assert.equal(quit.mock.callCount(), 1)
  const resumed = await launch(relaunches[0])
  await waitForWorker(t, async () => assert.equal((await resumed.connect()).live.prompts.length, 2))
  for (const prompt of (await resumed.connect()).live.prompts) await resumed.answer(prompt)
  for (const canvas of ids) {
    await waitForWorker(t, () => assert.equal(saved(canvas).run.status, 'completed'))
    const { run, progress } = saved(canvas)
    assert.equal(run.appRestarts[0].state, 'consumed')
    assert.deepEqual(progress.map(p => p.output), ['restart result', 'verify result'])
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
  assert.deepEqual(events(), ['chat', 'restart'])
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
  assert.deepEqual(events(), ['chat'])
  assert.deepEqual(relaunches, [])
  checkPrivate()
  await invoke('close-chat', 'chat')
  await t.waitFor(() => assert.equal(relaunches.length, 1))
  assert.equal(quit.mock.callCount(), 1)
  checkPrivate()
})

test('later unchecked Quick Chat wording clears a checked reply before close', async t => {
  const { chat, invoke, relaunches, builds, events, checkPrivate, quit } = await fixture(t)
  await chat('Private request', true)
  await chat('Restart Graphit.')
  assert.deepEqual(events(), ['chat', 'chat'])
  await invoke('close-chat', 'chat')
  assert.deepEqual(builds, [])
  assert.deepEqual(relaunches, [])
  assert.equal(quit.mock.callCount(), 0)
  checkPrivate()
})

test('an accepted AI proposal stays unchecked until explicitly enabled', async t => {
  const { chat, invoke, relaunches, builds, events, saved, quit } = await fixture(t)
  await chat('Private proposal')
  assert.deepEqual(events(), ['chat', 'proposed'])
  await invoke('close-chat', 'chat')
  const { id } = (await invoke('load')).canvases.find(doc => doc.graph.title === 'Proposed work')
  const { graph } = await invoke('review-canvas', id, 'accept')
  assert.equal(graph.nodes[0].restartApp, undefined)
  await invoke('run', graph, id, 'run')
  assert.equal(saved(id).run.status, 'completed')
  assert.deepEqual(builds, [])
  assert.deepEqual(relaunches, [])
  graph.nodes[0].restartApp = true
  await invoke('run', graph, id, 'run')
  assert.equal(saved(id).run.appRestarts[0].state, 'pending')
  assert.equal(builds.length, 1)
  assert.equal(relaunches.length, 1)
  assert.equal(quit.mock.callCount(), 1)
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

for (const task of ['repeat', 'chat']) {
  for (const checked of [true, false]) {
    const target = task === 'chat' ? 'Quick Chat' : 'node'
    test(target + ' steering cannot ' + (checked ? 'withdraw' : 'grant') + ' restart permission', async t => {
      const { id, invoke, chat, connect, events, workspace, builds, relaunches, quit, checkPrivate } = await fixture(t)
      const message = checked ? 'Do not restart Graphit.' : 'Restart Graphit.'
      const canvas = graph(task)
      canvas.nodes[0].restartApp = checked
      const request = task === 'chat' ? chat('Private repeat', checked) : invoke('run', canvas, id, 'run')
      const before = [task, checked ? 'accepted' : 'rejected']
      await waitForWorker(t, () => assert.deepEqual(events(), before))
      const [{ steerId }] = (await connect()).live.steers
      await invoke('steer', steerId, message, [])
      assert.deepEqual(events(), [...before, 'steered'])
      if (task === 'chat') {
        const [turn] = (await connect()).live.chats
        assert.equal(turn.submitted.restartApp, checked)
        assert.equal(turn.turns[0].restart, undefined)
      }
      assert.deepEqual(builds, [])
      writeFileSync(join(workspace, 'finish'), '')
      await request
      if (task === 'chat') await invoke('close-chat', 'chat')
      if (checked) await t.waitFor(() => assert.equal(quit.mock.callCount(), 1))
      assert.equal(builds.length, checked ? 1 : 0)
      assert.equal(relaunches.length, checked ? 1 : 0)
      checkPrivate()
    })
  }
}

for (const stage of ['prepareDesktop', 'launchDesktop']) {
  test('Stop during ' + stage + ' preserves work and cancels the restart', async t => {
    const { id, invoke, desktop, quit, events, saved } = await fixture(t)
    const paused = Promise.withResolvers()
    desktop[stage] = async (...args) => {
      const signal = args.at(-1)
      paused.resolve()
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      signal.throwIfAborted()
    }
    const job = invoke('run', graph(), id, 'run')
    await paused.promise
    await invoke('stop', id)
    await job
    assert.equal(quit.mock.callCount(), 0)
    assert.equal(saved(id).run.status, 'stopped')
    assert.deepEqual(saved(id).run.appRestarts ?? [], [])
    assert.deepEqual(saved(id).progress.map(p => p.output), ['restart result'])
    assert.deepEqual(events(), ['restart'])
  })
}

async function resumeAfterFailure(t, { id, invoke, events, saved, relaunches, launch }) {
  assert.equal(saved(id).run.status, 'interrupted')
  assert.equal(saved(id).run.appRestarts[0].state, 'failed')
  const before = events()
  await invoke('run', saved(id).graph, id, 'resume')
  assert.deepEqual(events(), before)
  assert.equal(saved(id).run.appRestarts[0].state, 'pending')
  assert.equal(relaunches.length, 1)
  const resumed = await launch(relaunches[0])
  await waitForWorker(t, () => assert.equal(saved(id).run.pendingDecisions.length, 1))
  await resumed.answer((await resumed.connect()).live.prompts[0])
  await waitForWorker(t, () => assert.equal(saved(id).run.status, 'completed'))
  assert.equal(saved(id).run.appRestarts[0].state, 'consumed')
  assert.deepEqual(events(), [...before, 'verify', 'answered'])
}

for (const stage of ['prepareDesktop', 'launchDesktop']) {
  test(stage + ' failure retries the restart before running children without replaying completed work', async t => {
    const fixtureApp = await fixture(t)
    const { id, invoke, events, desktop, quit, saved } = fixtureApp
    const original = desktop[stage]
    desktop[stage] = async () => { throw new Error('Private tool error') }
    await assert.rejects(invoke('run', graph(), id, 'run'), error => {
      assert.match(error.message, stage === 'prepareDesktop' ? /build and verify/ : /launch and confirm/)
      assert.match(error.message, /Resume/)
      assert.doesNotMatch(error.message, /Private tool error/)
      return true
    })
    assert.equal(quit.mock.callCount(), 0)
    assert.deepEqual(events(), ['restart'])
    assert.deepEqual(saved(id).progress.map(p => p.output), ['restart result'])
    desktop[stage] = original
    await resumeAfterFailure(t, fixtureApp)
  })
}

test('a wrong desktop reports failure and cannot resume work until the correct replacement launches', async t => {
  const { id, invoke, events, saved, launch, relaunches } = await fixture(t)
  await invoke('run', graph(), id, 'run')
  const wrong = await launch({ ...relaunches[0], build: { ...relaunches[0].build, proof: 'stale' } })
  assert.equal(wrong.errors.length, 1)
  assert.deepEqual(events(), ['restart'])
  await resumeAfterFailure(t, { ...wrong, events, saved, launch })
})

test('a Quick Chat build error is reported after close without losing privacy', async t => {
  const { chat, invoke, relaunches, desktop, quit, errors, checkPrivate } = await fixture(t)
  desktop.prepareDesktop = async () => { throw new Error('Private tool error') }
  await chat('Private request', true)
  await invoke('close-chat', 'chat')
  await t.waitFor(() => assert.equal(errors.length, 1))
  assert.match(errors[0][1], /build and verify/)
  assert.doesNotMatch(errors[0][1], /Private tool error/)
  assert.deepEqual(relaunches, [])
  assert.equal(quit.mock.callCount(), 0)
  checkPrivate()
})
