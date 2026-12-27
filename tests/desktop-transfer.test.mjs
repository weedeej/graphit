// node tests/desktop-transfer.test.mjs [absolute 0.1.28 package folder]
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const json = path => JSON.parse(readFileSync(path, 'utf8'))
const save = (path, value) => writeFileSync(path, JSON.stringify(value))
const source = dirname(import.meta.dirname)
const old = process.argv[2] ?? join(source, 'release', 'Graphit-0.1.28')
const graph = {
  title: 'Transfer',
  nodes: ['first', 'second', 'verify'].map((id, x) => ({
    id, x, y: 0, title: id, instruction: id, restartApp: id !== 'verify',
    ...(id === 'first' && { writeScope: ['src/index.html'] }),
  })),
  edges: [{ source: 'first', target: 'second' }, { source: 'second', target: 'verify' }],
}

// Drive only public desktop calls in disposable copies. Observe the running
// executable, profile, and actual rendered title in each process.
function driver() {
  const fs = require('node:fs')
  const { join } = require('node:path')
  const { app, dialog } = require('electron')
  const root = process.env.GRAPHIT_TRANSFER
  const record = value => fs.appendFileSync(join(root, 'windows'), JSON.stringify(value) + '\n')
  const fail = message => record({ error: String(message) })
  dialog.showErrorBox = (_, message) => fail(message)
  fs.watch(root, (_, name) => { if (name === 'close') app.quit() })
  app.once('browser-window-created', (_, win) => {
    win.webContents.once('did-finish-load', async () => {
      try {
        const evaluate = fn => win.webContents.executeJavaScript('(' + String(fn) + ')()')
        const title = await evaluate(() => document.title)
        record({ title, exe: process.execPath, pid: process.pid, profile: app.getPath('userData'),
          proof: app.commandLine.getSwitchValue('graphit-build') })
        if (title === 'Graphit') await evaluate(async () => {
          const { graphit } = window
          const [canvas] = (await graphit.load()).canvases
          await graphit.run(canvas.graph, canvas.id, 'run')
        })
        if (title === 'second') await evaluate(async () => {
          const { graphit } = window
          while ((await graphit.load()).canvases[0].run?.status !== 'completed') {
            await new Promise(resolve => requestAnimationFrame(resolve))
          }
          const project = (await graphit.load()).projects[0]
          await graphit.sendChat('temporary', project.id, 'chat', undefined, [], undefined, undefined, undefined, true)
          await graphit.closeChat('temporary')
        })
      } catch (error) {
        if (!win.isDestroyed()) fail(error)
      }
    })
  })
}

// The old task uses 0.1.28's readiness protocol. Subsequent turns never ask
// for a restart. Each checked turn changes the page the next desktop loads.
async function appServer() {
  const fs = require('node:fs')
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid)
  const turnId = 'turn'
  const event = (method, body, id) => send({ method, id, params: { threadId, turnId, ...body } })
  const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  for await (const line of input) {
    const { method, params, id } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'thread/start') send({ id, result: { thread: { id: threadId }, cwd: process.cwd(),
      instructionSources: [require('node:path').resolve('AGENTS.md')] } })
    else if (method === 'turn/start') {
      const task = params.outputSchema ? JSON.parse(params.input[0].text).currentNode.id : 'chat'
      fs.appendFileSync('turns', JSON.stringify({ task, pid: process.ppid }) + '\n')
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      if (task !== 'verify') {
        const path = 'src/index.html'
        const html = fs.readFileSync(path, 'utf8').replace(/<title>.*?<\/title>/, '<title>' + task + '</title>')
        fs.writeFileSync(path, html)
      }
      if (task === 'first') {
        event('item/tool/call', { tool: 'graphit_app_restart_ready', callId: 'ready',
          arguments: { conditionMet: false } }, 'ready')
        if (!JSON.parse((await input.next()).value).result.success) throw new Error('Legacy readiness failed.')
      }
      const text = task === 'chat' ? 'done' : JSON.stringify({ status: 'completed', output: task, additions: [] })
      event('item/completed', { item: { type: 'agentMessage', id: 'answer', phase: 'final_answer', text } })
      event('turn/completed', { turn: { id: turnId, status: 'completed' } })
    } else send({ id, result: {} })
  }
}

function stage(root, folder) {
  for (const path of ['src', 'scripts', 'package.json', 'package-lock.json', 'tsconfig.json', 'AGENTS.md',
    '../graphit/AGENTS.md', '../graphit/assets/icon.svg']) {
    cpSync(join(source, path), join(folder, path), { recursive: true })
  }
  for (const [path, pkg] of Object.entries(json(join(folder, 'package-lock.json')).packages)) {
    if (!path || (pkg.dev && !/esbuild|resvg|resedit|pe-library/.test(path))) continue
    if (existsSync(join(source, path))) cpSync(join(source, path), join(folder, path), { recursive: true })
  }
  symlinkSync(join(source, 'node_modules', 'electron'), join(folder, 'node_modules', 'electron'), 'junction')
  for (const entry of ['main', 'legacy-restart']) {
    appendFileSync(join(folder, 'src', entry + '.ts'), '\n;(' + driver.toString() + ')()\n')
  }
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  const older = join(root, 'older')
  cpSync(old, older, { recursive: true })
  const exe = join(older, 'Graphit.exe')
  const entry = join('resources', 'app', 'dist', 'main.cjs')
  execFileSync(process.execPath, ['scripts/bridge-restart.mjs', exe], { cwd: folder, windowsHide: true })
  for (const path of ['Graphit.exe', entry]) {
    assert.deepEqual(readFileSync(join(older, path)), readFileSync(join(old, path)))
  }
  return exe
}

test('0.1.28 transfers to each verified desktop once, including a checked Quick Chat on close', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-transfer-')))
  const folder = join(root, 'graphit-prototype')
  const profile = join(root, 'isolated profile')
  const path = join(profile, 'canvases', 'test', 'canvas.json')
  const windows = join(root, 'windows')
  t.after(async () => {
    writeFileSync(join(root, 'close'), '')
    const launches = records(windows)
    for (const { pid } of launches) if (pid) await t.waitFor(() => {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    }, { timeout: 30_000 })
    const link = join(folder, 'node_modules', 'electron')
    if (existsSync(link)) unlinkSync(link)
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  })
  const records = file => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(s => JSON.parse(s)) : []
  const exe = stage(root, folder)
  mkdirSync(dirname(path), { recursive: true })
  save(join(profile, 'library.json'), { projects: [{ id: 'project', folder }], canvases: ['test'], tabs: ['test'], activeId: 'test' })
  save(path, { id: 'test', projectId: 'project', graph, progress: [], activity: [] })
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath, GRAPHIT_TRANSFER: root, GIT_CEILING_DIRECTORIES: root }
  delete env.ELECTRON_RUN_AS_NODE
  const original = spawn(exe, ['--user-data-dir=' + profile], { env, cwd: folder, stdio: 'inherit', windowsHide: true })
  const expected = ['Graphit', 'first', 'second', 'chat']
  for (const title of expected) {
    await t.waitFor(() => {
      const seen = records(windows)
      assert.ok(seen.some(w => w.title === title) || seen.some(w => w.error), JSON.stringify(seen))
    }, { timeout: 30_000 })
    assert.equal(records(windows).find(w => w.error)?.error, undefined)
    const current = records(windows).find(w => w.title === title)
    if (title !== 'Graphit') {
      const cache = dirname(dirname(dirname(current.exe)))
      const published = json(join(cache, 'verified.json'))
      assert.equal(current.exe, join(cache, published.directory, 'Graphit', 'Graphit.exe'))
      assert.equal(createHash('sha256').update(JSON.stringify(published)).digest('hex'), current.proof)
    }
  }
  const launches = records(windows)
  assert.deepEqual(launches.map(w => w.title), expected)
  assert.equal(launches[0].exe, exe)
  assert.equal(launches[0].pid, original.pid)
  assert.equal(new Set(launches.map(w => w.exe)).size, launches.length)
  assert.equal(new Set(launches.map(w => w.pid)).size, launches.length)
  assert.ok(launches.every(w => w.profile === profile))
  assert.deepEqual(records(join(folder, 'turns')), ['first', 'second', 'verify', 'chat']
    .map((task, i) => ({ task, pid: launches[Math.min(i, 2)].pid })))
  assert.equal(json(path).run.status, 'completed')
  assert.deepEqual(json(path).progress.map(p => p.output), ['first', 'second', 'verify'])
  assert.deepEqual(json(path).run.appRestarts.map(r => r.state), ['consumed', 'consumed'])
  assert.equal(existsSync(join(profile, 'app-restart.json')), false)
  assert.equal(existsSync(join(folder, 'release')), false)
  t.diagnostic(launches.map(w => w.title + ' in ' + w.pid + ' at ' + w.exe).join('\n'))
})
