// node tests/runtime-handoff.test.mjs after building the desktop.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { _electron } from 'playwright-core'

const json = path => JSON.parse(readFileSync(path, 'utf8'))
const save = (path, value) => writeFileSync(path, JSON.stringify(value))
const producers = ['A', 'B', 'C']
const needs = [
  { kind: 'artifact', producerIds: producers, target: 'Rehearsal Compose definition', reason: 'Check the candidate.' },
  { kind: 'runtime', producerIds: producers, target: 'Private HTTPS rehearsal', reason: 'Verify the running services.' },
]
const graph = {
  title: 'Runtime handoff',
  nodes: [
    { id: 'start', title: 'Prepare', instruction: 'Prepare inputs.', x: 0, y: 230 },
    ...producers.map((id, i) => ({ id, title: 'Producer ' + id, instruction: 'Prepare ' + id, x: 414, y: i * 230 })),
    { id: 'D', title: 'Check result', instruction: 'Check the new features.', x: 828, y: 230, needs },
  ],
  edges: producers.flatMap(id => [{ source: 'start', target: id }, { source: id, target: 'D' }]),
}
graph.nodes[1].needs = [
  { kind: 'runtime', producerIds: ['start'], target: 'graphit_canvas_progress', reason: 'Read progress.' },
]
graph.nodes[2].needs = [{ kind: 'source', producerIds: ['start'], reason: 'Read the prepared source.' }]

// Record provider turns and hold C until the stopped run is resumed.
function appServer() {
  const fs = require('node:fs')
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid)
  let turnId, turns = 0
  function finish(text) {
    const item = { type: 'agentMessage', id: 'answer', phase: 'final_answer', text }
    send({ method: 'item/completed', params: { threadId, turnId, item } })
    send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
  }
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id, params, result } = JSON.parse(line)
    if (id === undefined) return
    if (id === 'progress') return finish(result.contentItems[0].text)
    if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    if (method !== 'turn/start') return send({ id, result: {} })
    turnId = String(++turns)
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    if (!params.outputSchema) {
      // Quick Chat observes the mentioned canvas even when D cannot start.
      return send({ id: 'progress', method: 'item/tool/call', params: {
        threadId, turnId, callId: 'progress', tool: 'graphit_canvas_progress', arguments: { canvasId: 'handoff' },
      } })
    }
    const { currentNode, buildDecisions, upstream } = JSON.parse(params.input[0].text)
    const record = { node: currentNode.id, buildDecisions, upstream }
    fs.appendFileSync(process.env.GRAPHIT_FIXTURE_LOG, JSON.stringify(record) + '\n')
    if (currentNode.id === 'C' && !fs.existsSync(process.env.GRAPHIT_FIXTURE_GATE)) return
    finish(JSON.stringify({ status: 'completed', output: currentNode.id + ' result', additions: [] }))
  })
}

test('a project join keeps Stop, Resume and Quick Chat status without a desktop build or replacement worker', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-handoff-')))
  const profile = join(root, 'profile')
  const folder = join(root, 'project')
  const gate = join(profile, 'release')
  const log = join(profile, 'turns')
  const id = 'handoff'
  const path = join(profile, 'canvases', id, 'canvas.json')
  let app, page
  t.after(async () => {
    await app?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  })
  mkdirSync(folder)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  save(join(profile, 'library.json'), { projects: [{ id: 'test', folder }], canvases: [id], tabs: [id], activeId: id })
  save(path, { id, projectId: 'test', graph, progress: [], activity: [] })
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath, GIT_CEILING_DIRECTORIES: root,
    GRAPHIT_FIXTURE_GATE: gate, GRAPHIT_FIXTURE_LOG: log }
  delete env.ELECTRON_RUN_AS_NODE
  const main = resolve(process.env.GRAPHIT_TEST_DIST || 'dist', 'main.cjs')
  const button = name => page.getByRole('button', { name, exact: true })
  const turns = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const saved = () => page.evaluate(async () => (await window.graphit.load()).canvases[0])
  const ended = () => page.waitForFunction(() => window.ended)
  async function open(action) {
    app = await _electron.launch({ cwd: root, args: [main, '--user-data-dir=' + profile], env })
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    page = await app.firstWindow()
    await button(action).waitFor()
    await page.evaluate(() => {
      window.nodes = {}
      window.updates = []
      window.graphit.onProgress(event => { window.nodes[event.nodeId] = event.status })
      window.graphit.onBuildDecisions(update => window.updates.push(update))
      window.graphit.onRunEnded(() => { window.ended = true })
    })
  }
  async function checkStatus(run, state) {
    const reply = await page.evaluate(({ id, title }) => {
      const message = '@' + title
      return window.graphit.sendChat('observer', 'test', message, undefined, [{ id, start: 0, end: message.length }])
    }, { id, title: graph.title })
    const live = JSON.parse(reply)
    assert.equal(live.canvasId, id)
    assert.deepEqual(live.buildDecisions ?? [], run.buildDecisions)
    const updates = await page.evaluate(() => window.updates)
    if (updates.length) assert.deepEqual(updates.at(-1).buildDecisions, run.buildDecisions)
    assert.equal(await page.getByRole('img', { name: /^(Build|Restart|Runtime)/ }).count(), 0)
    if (process.env.GRAPHIT_TEST_SCREENSHOTS) {
      for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme })
        const path = join(process.env.GRAPHIT_TEST_SCREENSHOTS, 'handoff-' + state + '-' + colorScheme + '.png')
        await page.screenshot({ path, animations: 'disabled' })
      }
    }
  }
  const childNeeds = run => run.buildDecisions.filter(d => d.childId === 'D')
  const parent = event => event.nodeId !== 'D'
  await open('Run')
  await button('Run').click()
  await page.waitForFunction(() => window.nodes.A === 'completed' && window.nodes.B === 'completed' &&
    window.nodes.C === 'running')
  await t.waitFor(() => assert.ok(turns().some(turn => turn.node === 'C')))
  const first = await saved()
  assert.equal(first.run.status, 'running')
  assert.deepEqual(childNeeds(first.run).map(d => [d.need, d.state]), needs.map(need => [need, 'declared']))
  assert.deepEqual(first.run.buildDecisions.filter(d => d.childId === 'B').map(d => [d.need, d.state]),
    [[graph.nodes[2].needs[0], 'satisfied']])
  assert.deepEqual(turns().map(t => t.node).sort(), [...producers, 'start'])
  for (const { node, buildDecisions } of turns()) {
    assert.deepEqual(buildDecisions, first.run.buildDecisions.filter(d => d.childId === node || d.need.producerIds.includes(node)))
  }
  await checkStatus(first.run, 'waiting')
  await button('Stop').click()
  await ended()
  const stopped = json(path)
  assert.equal(stopped.run.status, 'stopped')
  assert.deepEqual(stopped.run.buildDecisions, [])
  assert.equal(stopped.progress.find(p => p.nodeId === 'C').status, 'stopped')
  assert.equal(stopped.progress.some(p => !parent(p)), false)
  await checkStatus(stopped.run, 'stopped')

  const beforeResume = turns()
  writeFileSync(gate, 'continue')
  await page.evaluate(() => { window.ended = false })
  await button('Resume').click()
  await ended()
  const completed = json(path)
  assert.equal(completed.run.status, 'completed')
  assert.equal(completed.run.id, first.run.id)
  assert.notEqual(completed.run.dispatchId, first.run.dispatchId)
  assert.deepEqual(turns().slice(beforeResume.length).map(t => t.node), ['C', 'D'])
  const child = turns().at(-1)
  assert.deepEqual(child.upstream.map(item => [item.id, item.output]), producers.map(id => [id, id + ' result']))
  assert.deepEqual(child.buildDecisions, childNeeds(completed.run))
  assert.deepEqual(child.buildDecisions.map(d => [d.need, d.state]), needs.map(need => [need, 'declared']))
  for (const checkpoint of first.progress.filter(p => p.status === 'completed')) {
    assert.deepEqual(completed.progress.find(p => p.nodeId === checkpoint.nodeId), checkpoint)
  }
  await checkStatus(completed.run, 'completed')
  await page.evaluate(() => window.graphit.closeChat('observer'))
  await app.close()
  app = undefined

  // Restore the on-disk state left when the old desktop refused a project
  // dependency after its producers finished. No consumer turn had started.
  const legacy = structuredClone(completed)
  legacy.run.status = 'interrupted'
  legacy.run.buildDecisions = childNeeds(legacy.run).map(({ childId, need }) => ({
    childId, need, state: 'failed', reason: 'This project has no registered Graphit build recipe.',
  }))
  const waiting = legacy.run.nodes.find(node => node.nodeId === 'D')
  waiting.status = 'waiting'
  waiting.attemptIds = []
  delete waiting.checkpointKey
  legacy.progress = legacy.progress.filter(parent)
  legacy.activity = legacy.activity.filter(parent)
  legacy.usageAttempts = legacy.usageAttempts.filter(parent)
  save(path, legacy)

  await open('Resume')
  const interrupted = await saved()
  assert.equal(interrupted.run.status, 'interrupted')
  assert.equal(interrupted.run.nodes.find(n => n.nodeId === 'D').status, 'ready')
  assert.deepEqual(interrupted.progress, legacy.progress)
  assert.deepEqual(interrupted.run.buildDecisions, child.buildDecisions)
  await checkStatus(interrupted.run, 'interrupted')
  const beforeRecovery = turns()
  await button('Resume').click()
  await ended()
  const restored = json(path)
  assert.equal(restored.run.status, 'completed')
  assert.equal(restored.run.id, legacy.run.id)
  assert.notEqual(restored.run.dispatchId, legacy.run.dispatchId)
  assert.deepEqual(restored.progress.filter(parent), legacy.progress)
  assert.deepEqual(restored.usageAttempts.filter(parent), legacy.usageAttempts)
  assert.deepEqual(turns(), [...beforeRecovery, child])
  await checkStatus(restored.run, 'recovered')
  await page.evaluate(() => window.graphit.closeChat('observer'))
  assert.equal(existsSync(join(profile, 'intermediate-builds')), false)
})
