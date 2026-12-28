// node tests/runtime-handoff.test.mjs. GRAPHIT_TEST_KEEP=1 retains a fixture for GRAPHIT_TEST_REUSE=<path>.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { _electron } from 'playwright-core'

const json = path => JSON.parse(readFileSync(path, 'utf8'))
const save = (path, value) => writeFileSync(path, JSON.stringify(value))
const producers = ['A', 'B', 'C']
const features = ['graphit_preview', 'graphit_export']
const needs = features.map(target => ({ kind: 'runtime', producerIds: producers, target, reason: 'Check ' + target }))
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

// This is the only provider. Record which runtime actually launched each turn.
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
    const { currentNode, buildDecisions, graphit_preview, graphit_export } = JSON.parse(params.input[0].text)
    const runtime = process.env.GRAPHIT_FIXTURE_RUNTIME
    const record = { node: currentNode.id, runtime, buildDecisions, graphit_preview, graphit_export }
    fs.appendFileSync(process.env.GRAPHIT_FIXTURE_LOG, JSON.stringify(record) + '\n')
    if (currentNode.id === 'C') {
      const lock = new Int32Array(new SharedArrayBuffer(4))
      while (!fs.existsSync(process.env.GRAPHIT_FIXTURE_GATE + '.parents')) Atomics.wait(lock, 0, 0, 25)
    }
    finish(JSON.stringify({ status: 'completed', output: currentNode.id + ' on ' + runtime, additions: [] }))
  })
}

// Added only to the disposable copy after staging the original desktop. Hold the
// new runtime at startup while the test inspects the checkpoint or clicks Stop.
function replacement() {
  const fs = require('node:fs')
  const gate = process.env.GRAPHIT_FIXTURE_GATE
  fs.appendFileSync(gate + '.starts', 'started\n')
  const lock = new Int32Array(new SharedArrayBuffer(4))
  while (!fs.existsSync(gate)) Atomics.wait(lock, 0, 0, 25)
  if (fs.readFileSync(gate, 'utf8') === 'fail') throw new Error('Fixture startup failed.')
  process.env.GRAPHIT_FIXTURE_RUNTIME = 'replacement'
}

function stage(t) {
  const temp = realpathSync.native(tmpdir())
  if (process.env.GRAPHIT_TEST_REUSE) {
    const root = realpathSync.native(process.env.GRAPHIT_TEST_REUSE)
    assert.equal(dirname(root), temp)
    assert.match(basename(root), /^graphit-handoff-\w+$/)
    assert.equal(json(join(root, 'fixture.json')).source, import.meta.dirname)
    return root
  }
  const root = mkdtempSync(join(temp, 'graphit-handoff-'))
  const source = join(import.meta.dirname, '../../..')
  const repository = join(root, 'graphit')
  const folder = join(repository, 'apps/desktop')
  if (!process.env.GRAPHIT_TEST_KEEP) t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  })
  else t.diagnostic('Staged at ' + root)
  for (const path of ['package.json', 'package-lock.json', 'apps/desktop/src', 'apps/desktop/scripts/build.mjs',
    'apps/desktop/package.json', 'apps/desktop/tsconfig.json', 'apps/desktop/assets/icon.svg']) {
    cpSync(join(source, path), join(repository, path), { recursive: true })
  }
  // The verifier checks real input paths. A junction to the development
  // checkout would give esbuild paths outside this isolated project.
  for (const [path, pkg] of Object.entries(json(join(repository, 'package-lock.json')).packages)) {
    if (!path.includes('node_modules/') || pkg.link || (pkg.dev && !/esbuild|resvg/.test(path))) continue
    if (existsSync(join(source, path))) cpSync(join(source, path), join(repository, path), { recursive: true })
  }
  const stage = join(root, 'desktop')
  mkdirSync(stage)
  execFileSync(process.execPath, ['scripts/build.mjs', '--intermediate', stage, 'Graphit'], {
    cwd: folder, windowsHide: true,
  })
  const registry = join(folder, 'src/runtime-capabilities.json')
  save(registry, [...json(registry), ...features])
  // The new runtime actually previews and exports upstream results to its provider.
  const codex = join(folder, 'src/codex.ts')
  cpSync(codex, join(folder, 'src/original-codex.ts'))
  writeFileSync(codex, `
    import { runNode as dispatch } from './original-codex'
    export * from './original-codex'
    ;(${replacement.toString()})()
    export function runNode(cwd, prompt, ...args) {
      const task = JSON.parse(prompt)
      task.graphit_preview = task.upstream.map(input => input.output).join(' | ')
      task.graphit_export = Object.fromEntries(task.upstream.map(input => [input.id, input.output]))
      return dispatch(cwd, JSON.stringify(task), ...args)
    }
  `)
  save(join(root, 'fixture.json'), { source: import.meta.dirname })
  return root
}

test('a join switches only the dependent task and respects Stop and failed startup', async t => {
  let gate, app
  t.after(async () => {
    if (app) {
      writeFileSync(gate + '.parents', 'finish')
      writeFileSync(gate, 'finish')
      await app.close()
    }
  })
  const root = stage(t)
  const profile = mkdtempSync(join(root, 'profile-'))
  const folder = join(root, 'graphit-workspace')
  mkdirSync(folder, { recursive: true })
  gate = join(profile, 'release')
  const log = join(profile, 'turns')
  const cache = join(root, 'verified')
  const builds = join(profile, 'intermediate-builds')
  if (existsSync(cache)) cpSync(cache, builds, { recursive: true })
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  const id = 'handoff'
  const path = join(profile, 'canvases', id, 'canvas.json')
  mkdirSync(dirname(path), { recursive: true })
  save(join(profile, 'library.json'), { projects: [{ id: 'test', folder }], canvases: [id], tabs: [id], activeId: id })
  save(path, { id, projectId: 'test', graph, progress: [], activity: [] })
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath, GIT_CEILING_DIRECTORIES: root,
    GRAPHIT_FIXTURE_GATE: gate, GRAPHIT_FIXTURE_LOG: log, GRAPHIT_FIXTURE_RUNTIME: 'original' }
  delete env.ELECTRON_RUN_AS_NODE
  const main = join(root, 'desktop/dist/main.cjs')
  app = await _electron.launch({ cwd: root, args: [main, '--user-data-dir=' + profile], env })
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  const page = await app.firstWindow()
  const button = name => page.getByRole('button', { name, exact: true })
  const turns = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  // Resume restores graph order. Parallel checkpoints can arrive in any order.
  const checkpoints = canvas => canvas.progress.toSorted((a, b) => a.nodeId.localeCompare(b.nodeId))
  const replacementBuild = canvas => canvas.run.buildDecisions.find(d => d.childId === 'D').build
  const updates = () => page.evaluate(() => window.updates)
  const ended = () => page.waitForFunction(() => window.ended)
  const markers = page.getByRole('img', { name: /^(Build|Restart|Runtime)/ })
  const publicDecisions = decisions => decisions.map(({ build, ...decision }) => decision)
  async function checkHeader(status, text, target = 'Check result') {
    const control = page.getByRole('button').filter({ hasText: text, has: page.getByTitle(status, { exact: true }) })
    await control.click()
    const inspector = page.getByRole('complementary', { name: 'Node' })
    assert.equal(await inspector.getByLabel('Title', { exact: true }).inputValue(), target)
    if (target === 'Check result') {
      assert.equal(await inspector.getByRole('button', { name: 'Retry node' }).count(), 0)
      assert.equal(await inspector.getByRole('heading', { name: /Running|Output|Error|Stopped/ }).count(), 0)
    }
    await inspector.getByRole('button', { name: 'Close', exact: true }).click()
  }
  async function checkStatus(run, label, state) {
    const reply = await page.evaluate(({ id, title }) => {
      const message = '@' + title
      return window.graphit.sendChat('observer', 'test', message, undefined, [{ id, start: 0, end: message.length }])
    }, { id, title: graph.title })
    const live = JSON.parse(reply)
    assert.equal(live.canvasId, id)
    assert.deepEqual(live.buildDecisions ?? [], publicDecisions(run.buildDecisions))
    assert.deepEqual((await updates()).at(-1).buildDecisions, run.buildDecisions)
    if (label) {
      const marker = page.getByRole('img', { name: label + ' for Check result', exact: true })
      await button('Activity').hover()
      await marker.hover()
      const { reason } = run.buildDecisions.find(d => d.childId === 'D')
      await page.getByRole('tooltip').getByText(reason, { exact: true }).waitFor()
      assert.equal(await markers.count(), 1)
    } else await markers.waitFor({ state: 'hidden' })
    await screenshots(state)
  }
  async function screenshots(state) {
    if (!process.env.GRAPHIT_TEST_SCREENSHOTS) return
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme })
      const path = join(process.env.GRAPHIT_TEST_SCREENSHOTS, 'handoff-' + state + '-' + colorScheme + '.png')
      await page.screenshot({ path, animations: 'disabled' })
    }
  }
  await button('Run').waitFor()
  await page.evaluate(() => {
    window.nodes = {}
    window.graphit.onProgress(event => { window.nodes[event.nodeId] = event.status })
    window.graphit.onBuildDecisions(update => window.updates.push(update))
    window.graphit.onRunEnded(() => { window.ended = true })
  })
  async function begin(action, inspectParents = false) {
    await page.evaluate(() => { window.ended = false; window.updates = [] })
    await button(action).click()
    if (inspectParents) {
      await page.waitForFunction(() => window.nodes.A === 'completed' && window.nodes.B === 'completed' &&
        window.nodes.C === 'running')
      const { run } = json(path)
      const expected = publicDecisions(run.buildDecisions)
      assert.deepEqual(expected.filter(d => d.childId === 'D').map(d => [d.need, d.state]),
        needs.map(need => [need, 'anticipated']))
      assert.deepEqual(expected.filter(d => d.childId === 'B').map(d => [d.need, d.state]),
        [[graph.nodes[2].needs[0], 'satisfied']])
      await checkStatus(run, 'Restart anticipated', 'anticipated')
      await checkHeader('In progress', '3 / 5', 'Producer C')
      writeFileSync(gate + '.parents', 'continue')
    }
    await page.waitForFunction(() => window.ended || window.updates.some(u =>
      u.buildDecisions.some(d => d.state === 'restarting')))
    const saved = json(path)
    assert.equal(saved.run.status, 'running', JSON.stringify(saved.run.buildDecisions))
    const { run } = saved
    const decisions = run.buildDecisions.filter(d => d.childId === 'D')
    assert.deepEqual(decisions.map(d => d.state), needs.map(() => 'restarting'))
    assert.ok(decisions.every(d => d.build.path === decisions[0].build.path))
    assert.deepEqual((await updates()).at(-1).buildDecisions, run.buildDecisions)
    assert.deepEqual(saved.progress.map(p => p.nodeId).sort(), [...producers, 'start'])
    assert.ok(saved.progress.every(p => p.status === 'completed' && p.output === p.nodeId + ' on original'))
    return saved
  }

  const first = await begin('Run', true)
  const expected = publicDecisions((await updates())[0].buildDecisions)
  assert.deepEqual(turns().map(t => t.node).sort(), [...producers, 'start'])
  for (const { node, buildDecisions } of turns()) {
    assert.deepEqual(buildDecisions, expected.filter(d => d.childId === node || d.need.producerIds.includes(node)))
  }
  await t.waitFor(() => assert.ok(existsSync(gate + '.starts')))
  if (process.env.GRAPHIT_TEST_KEEP && !existsSync(cache)) cpSync(builds, cache, { recursive: true })
  await checkStatus(first.run, 'Restarting', 'restarting')
  await checkHeader('In progress', '4 / 5')
  writeFileSync(gate, 'continue')
  await ended()
  const completed = json(path)
  assert.equal(completed.run.status, 'completed', JSON.stringify(completed.run.buildDecisions))
  assert.equal(completed.run.id, first.run.id)
  assert.equal(completed.run.dispatchId, first.run.dispatchId)
  const events = await updates()
  assert.ok(events.every(u => u.canvasId === id && u.dispatchId === first.run.dispatchId &&
    u.buildDecisions.find(d => d.childId === 'A').state === 'satisfied'))
  assert.deepEqual(events.at(-1).buildDecisions, completed.run.buildDecisions)
  assert.ok(completed.run.buildDecisions.every(d => d.state === 'satisfied'))
  assert.equal(readFileSync(gate + '.starts', 'utf8'), 'started\n')
  assert.deepEqual(turns().map(turn => turn.node).sort(), [...producers, 'D', 'start'])
  const child = turns().find(turn => turn.node === 'D')
  assert.equal(child.runtime, 'replacement')
  assert.equal(child.graphit_preview, 'A on original | B on original | C on original')
  assert.deepEqual(child.graphit_export, { A: 'A on original', B: 'B on original', C: 'C on original' })
  assert.ok(turns().filter(turn => turn.node !== 'D').every(turn =>
    !('graphit_preview' in turn) && !('graphit_export' in turn)))
  assert.deepEqual(child.buildDecisions.map(d => [d.need, d.state]), needs.map(need => [need, 'satisfied']))
  assert.deepEqual(child.buildDecisions, publicDecisions(completed.run.buildDecisions.filter(d => d.childId === 'D')))
  await checkStatus(completed.run, undefined, 'completed')

  unlinkSync(gate)
  const retry = await begin('Run')
  await t.waitFor(() => assert.equal(readFileSync(gate + '.starts', 'utf8'), 'started\nstarted\n'))
  assert.deepEqual(replacementBuild(retry), replacementBuild(first))
  assert.ok(!(await updates()).some(update => update.buildDecisions.some(d => d.state === 'building')))
  await checkStatus(retry.run, 'Restarting', 'reuse')
  await checkHeader('In progress', '4 / 5')
  const beforeStop = turns()
  await button('Stop').click()
  await ended()
  assert.equal(json(path).run.status, 'stopped')
  assert.deepEqual(json(path).run.buildDecisions, [])
  await checkStatus(json(path).run, undefined, 'stopped')
  await checkHeader('Stopped', 'Stopped')
  assert.deepEqual(turns(), beforeStop)
  assert.deepEqual(checkpoints(json(path)), checkpoints(retry))
  const resumed = await begin('Resume')
  assert.equal(resumed.run.id, retry.run.id)
  assert.notEqual(resumed.run.dispatchId, retry.run.dispatchId)
  assert.deepEqual(replacementBuild(resumed), replacementBuild(first))
  writeFileSync(gate, 'fail')
  await ended()
  const failed = json(path)
  assert.equal(failed.run.status, 'interrupted')
  assert.equal(failed.run.nodes.find(n => n.nodeId === 'D').status, 'waiting')
  assert.ok(failed.run.buildDecisions.some(d => d.childId === 'D' && d.state === 'failed'))
  await checkStatus(failed.run, 'Runtime failed', 'failed')
  await checkHeader('Failed', 'Failed')
  assert.deepEqual(turns(), beforeStop)
  assert.deepEqual(checkpoints(failed), checkpoints(retry))
  assert.deepEqual(failed.usageAttempts, retry.usageAttempts)
  assert.equal(turns().filter(turn => turn.node === 'D').length, 1)

  unlinkSync(gate)
  const recovery = await begin('Resume')
  assert.equal(recovery.run.id, failed.run.id)
  assert.notEqual(recovery.run.dispatchId, failed.run.dispatchId)
  assert.deepEqual(replacementBuild(recovery), replacementBuild(first))
  const previousTurns = turns()
  writeFileSync(gate, 'continue')
  await ended()
  const restored = json(path)
  assert.equal(restored.run.status, 'completed')
  assert.equal(restored.run.id, recovery.run.id)
  assert.equal(restored.run.dispatchId, recovery.run.dispatchId)
  const parent = event => event.nodeId !== 'D'
  assert.deepEqual(checkpoints(restored).filter(parent), checkpoints(retry))
  assert.deepEqual(restored.usageAttempts.filter(parent), retry.usageAttempts.filter(parent))
  assert.deepEqual(turns(), [...previousTurns, child])
  await checkStatus(restored.run, undefined, 'restored')
  await page.evaluate(() => window.graphit.closeChat('observer'))
})
