// After npm run build, run node tests/background-run.test.mjs from the project root.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import electron from 'electron'
import { _electron } from 'playwright-core'

// GRAPHIT_CODEX points at Node. This fixture reports turns and decisions, never executes commands.
async function appServer() {
  const { appendFileSync, watch, writeFileSync } = require('node:fs')
  const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  const send = packet => console.log(JSON.stringify(packet))
  const record = value => appendFileSync('events', value + '\n')
  const threadId = String(process.pid)
  const turnId = 'turn'
  const event = (method, data, id) => send({ method, id, params: { threadId, turnId, ...data } })
  const say = (phase, text) => event('item/completed', { item: { id: phase, type: 'agentMessage', phase, text } })
  for await (const line of input) {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'thread/start') {
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      const { currentNode, upstream } = JSON.parse(params.input[0].text)
      record(currentNode.id)
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      event('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 12 } } })
      let output
      if (currentNode.id === 'Draft') {
        await new Promise(resolve => {
          const watcher = watch('.', { persistent: false }, (_, file) => {
            if (file !== 'finish-draft') return
            watcher.close()
            resolve()
          })
          say('commentary', 'Preparing the draft')
        })
        output = 'Draft ready'
      } else if (currentNode.id === 'Review') {
        writeFileSync('review.pid', threadId)
        event('item/commandExecution/requestApproval', {
          command: 'git status', availableDecisions: ['accept', 'decline'],
        }, 'approval')
        const { result } = JSON.parse((await input.next()).value)
        record(result.decision)
        output = upstream[0].output + ' with decision ' + result.decision
      } else output = 'Summary of ' + upstream[0].output
      say('final_answer', JSON.stringify({ status: 'completed', output, additions: [] }))
      event('turn/completed', { turn: { id: turnId, status: 'completed' } })
    } else send({ id, result: {} })
  }
}

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const usage = canvas => canvas.usageAttempts.map(a => [a.nodeId, a.status, a.inputTokens])

async function reconnectAtApproval(t) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-background-run-')))
  let app
  t.after(async () => {
    await app?.close()
    rmSync(profile, { recursive: true, force: true, maxRetries: 10 })
  })
  const folder = join(profile, 'Website')
  mkdirSync(folder)
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  const events = () => readFileSync(join(folder, 'events'), 'utf8').trim().split('\n')
  const id = 'notes'
  const directory = join(profile, 'canvases', id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [{ id: 'site', folder }], canvases: [id], tabs: [id], activeId: id,
  }))
  const path = join(directory, 'canvas.json')
  const nodes = ['Draft', 'Review', 'Summary'].map((id, index) => ({
    id, title: id, instruction: id, x: index * 414, y: 0,
  }))
  const edges = [{ source: 'Draft', target: 'Review' }, { source: 'Review', target: 'Summary' }]
  const graph = { title: 'Notes', nodes, edges }
  writeFileSync(path, JSON.stringify({ id, projectId: 'site', graph, progress: [], activity: [] }))
  const saved = () => JSON.parse(readFileSync(path, 'utf8'))
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  const cwd = fileURLToPath(new URL('..', import.meta.url))
  const args = [join(cwd, 'dist', 'main.cjs'), '--user-data-dir=' + profile]
  app = await _electron.launch({ cwd, args, env })
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  const original = await app.firstWindow()
  await button(original, 'Run').click()
  await original.getByRole('log').getByText('Preparing the draft').waitFor()
  const { run } = saved()
  const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  const win = await app.browserWindow(original)
  await Promise.all([original.waitForEvent('close'), win.evaluate(window => window.close())])
  await t.waitFor(async () => assert.equal(await windows(), 0))

  writeFileSync(join(folder, 'finish-draft'), '')
  await t.waitFor(() => assert.equal(saved().run.pendingDecisions.length, 1), { timeout: 30_000 })
  const detached = saved()
  assert.equal(await windows(), 0)
  assert.equal(detached.run.dispatchId, run.dispatchId)
  assert.equal(detached.run.status, 'running')
  assert.equal(detached.progress.find(p => p.nodeId === 'Draft').output, 'Draft ready')
  assert.deepEqual(usage(detached), [['Draft', 'completed', 12], ['Review', 'running', 12]])
  const [request] = detached.run.pendingDecisions
  assert.equal(request.kind, 'approval')
  assert.equal(request.attemptId, detached.usageAttempts[1].attemptId)
  assert.deepEqual(events(), ['Draft', 'Review'])

  // A real second launch should open a new window in the original process and then exit.
  const other = spawn(electron, args, { cwd, env, windowsHide: true, stdio: 'ignore' })
  let page
  try {
    const [opened, [code]] = await Promise.all([app.waitForEvent('window'), once(other, 'exit')])
    assert.equal(code, 0)
    page = opened
  } finally {
    if (other.exitCode === null && other.signalCode === null) other.kill()
  }
  await button(page.locator('header'), 'Stop').waitFor()
  await page.getByRole('button', { name: /1 \/ 3/ }).click()
  const form = page.getByRole('complementary', { name: 'Node' }).getByRole('form', { name: 'Allow command?' })
  await form.getByText('git status').waitFor()
  assert.equal(await windows(), 1)
  const restored = await page.evaluate(async () => (await window.graphit.load()).canvases[0])
  assert.equal(restored.run.id, run.id)
  assert.equal(restored.run.dispatchId, run.dispatchId)
  assert.deepEqual(restored.run.pendingDecisions, [request])
  assert.deepEqual(usage(restored), usage(detached))
  assert.deepEqual(restored.usageAttempts.map(a => a.attemptId), detached.usageAttempts.map(a => a.attemptId))
  await assert.rejects(page.evaluate(({ graph, id }) => window.graphit.run(graph, id, 'run'), { graph, id }),
    /already running/i)
  assert.deepEqual(events(), ['Draft', 'Review'])
  return { app, page, form, saved, events, run, folder }
}

test('nodes advance without a window and a second launch reconnects to the same pending decision', async t => {
  const { page, form, saved, events, run } = await reconnectAtApproval(t)
  await button(form, 'Decline').click()
  await button(page, 'Run').waitFor()
  await page.getByRole('button', { name: /3 \/ 3/ }).click()
  const summary = 'Summary of Draft ready with decision decline'
  await page.getByRole('complementary', { name: 'Node' }).getByText(summary, { exact: true }).waitFor()
  const done = saved()
  assert.equal(done.run.dispatchId, run.dispatchId)
  assert.equal(done.run.status, 'completed')
  assert.deepEqual(done.run.pendingDecisions, [])
  assert.equal(done.progress.find(p => p.nodeId === 'Summary').output, summary)
  assert.deepEqual(usage(done), [['Draft', 'completed', 12], ['Review', 'completed', 12], ['Summary', 'completed', 12]])
  assert.deepEqual(events(), ['Draft', 'Review', 'decline', 'Summary'])
})

test('Stop after reconnect ends the waiting worker without deciding or starting its child', async t => {
  const { app, page, form, saved, events, run, folder } = await reconnectAtApproval(t)
  const worker = Number(readFileSync(join(folder, 'review.pid'), 'utf8'))
  const win = await app.browserWindow(page)
  await win.evaluate(window => {
    window.once('close', event => event.preventDefault())
    window.close()
  })
  await button(form, 'Stop').click()
  await button(page, 'Resume').waitFor()
  await page.getByRole('heading', { name: 'Stopped' }).waitFor()
  assert.equal(await form.count(), 0)
  // Signal zero only checks whether the fixture process still exists.
  await t.waitFor(() => assert.throws(() => process.kill(worker, 0), { code: 'ESRCH' }))
  const stopped = saved()
  assert.equal(stopped.run.dispatchId, run.dispatchId)
  assert.equal(stopped.run.status, 'stopped')
  assert.deepEqual(stopped.run.pendingDecisions, [])
  assert.deepEqual(usage(stopped), [['Draft', 'completed', 12], ['Review', 'stopped', 12]])
  assert.equal(stopped.progress.find(p => p.nodeId === 'Draft').output, 'Draft ready')
  assert.equal(stopped.progress.find(p => p.nodeId === 'Review').status, 'stopped')
  assert.ok(!stopped.progress.some(p => p.nodeId === 'Summary'))
  assert.deepEqual(events(), ['Draft', 'Review'])
})
