// Run node tests/build-dispatch.test.mjs after building the desktop.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { _electron } from 'playwright-core'

// Node serves the disposable project's app-server. Record every turn, including unexpected calls.
function appServer() {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid)
  const turnId = 'turn'
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    if (method !== 'turn/start') return send({ id, result: {} })
    let nodeId
    try { nodeId = JSON.parse(params.input[0].text).currentNode.id } catch { nodeId = 'unexpected' }
    require('node:fs').appendFileSync('turns', nodeId + '\n')
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    const text = JSON.stringify({ status: 'completed', output: 'Checked.', additions: [] })
    const item = { type: 'agentMessage', id: 'answer', phase: 'final_answer', text }
    send({ method: 'item/completed', params: { threadId, turnId, item } })
    send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
  })
}

test('the desktop passes project needs to the child without launching builds or claiming verification', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-build-dispatch-')))
  const profile = join(root, 'profile')
  const folder = join(root, 'Guide')
  let app
  t.after(async () => {
    await app?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  })
  mkdirSync(folder)
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  const id = 'guide'
  const directory = join(profile, 'canvases', id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [{ id: 'docs', folder }], canvases: [id], tabs: [id], activeId: id,
  }))
  const source = { kind: 'source', producerIds: ['draft'], reason: 'Read the draft.' }
  const runtime = {
    kind: 'runtime', target: 'Private HTTPS preview', producerIds: ['draft'], reason: 'Check live progress.',
  }
  const archive = {
    kind: 'artifact', target: 'guide.zip', producerIds: ['source', 'runtime'], reason: 'Inspect the archive.',
  }
  const nodes = [
    { id: 'draft', title: 'Draft guide', instruction: 'Write the guide.', x: 0, y: 128 },
    { id: 'source', title: 'Review draft', instruction: source.reason, needs: [source], x: 414, y: 0 },
    { id: 'runtime', title: 'Check progress', instruction: runtime.reason, needs: [runtime], x: 414, y: 256 },
    { id: 'archive', title: 'Check archive', instruction: archive.reason, needs: [archive], x: 828, y: 128 },
  ]
  const edges = nodes.flatMap(node => node.needs?.[0].producerIds.map(source => ({ source, target: node.id })) ?? [])
  const path = join(directory, 'canvas.json')
  writeFileSync(path, JSON.stringify({
    id, projectId: 'docs', graph: { title: 'Guide checks', nodes, edges }, progress: [], activity: [],
  }))

  const env = { ...process.env, GRAPHIT_CODEX: process.execPath, GIT_CEILING_DIRECTORIES: root }
  delete env.ELECTRON_RUN_AS_NODE
  const main = resolve(process.env.GRAPHIT_TEST_DIST || 'dist', 'main.cjs')
  app = await _electron.launch({ args: [main, '--user-data-dir=' + profile], env })
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  const page = await app.firstWindow()
  const start = page.getByRole('button', { name: 'Run', exact: true })
  await start.waitFor()
  await page.evaluate(() => {
    window.updates = []
    window.graphit.onBuildDecisions(update => window.updates.push(update))
  })
  await start.click()
  await page.waitForFunction(() => window.updates.some(update => update.status !== 'running'))
  const updates = await page.evaluate(() => window.updates)
  const { run, usageAttempts } = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(run.status, 'completed')
  assert.ok(updates.every(update => update.canvasId === id && update.dispatchId === run.dispatchId))
  assert.ok(updates.some(update => update.status === 'running' &&
    update.buildDecisions.some(d => d.childId === 'archive' && d.state === 'declared')))
  assert.ok(updates.every(update => update.buildDecisions.every(d =>
    d.state === (d.need.kind === 'source' ? 'satisfied' : 'declared'))))
  assert.equal(updates.at(-1).status, run.status)
  assert.deepEqual(updates.at(-1).buildDecisions, run.buildDecisions)
  assert.ok(run.buildDecisions.every(d => d.reason.trim() && !d.build))
  assert.deepEqual(Object.fromEntries(run.buildDecisions.map(d => [d.childId, [d.need, d.state]])), {
    source: [source, 'satisfied'], runtime: [runtime, 'declared'], archive: [archive, 'declared'],
  })
  const admitted = ['archive', 'draft', 'runtime', 'source']
  const turns = readFileSync(join(folder, 'turns'), 'utf8').trim().split('\n')
  assert.equal(turns[0], 'draft')
  assert.equal(turns.at(-1), 'archive')
  assert.deepEqual(turns.sort(), admitted)
  assert.deepEqual(usageAttempts.map(attempt => attempt.nodeId).sort(), admitted)

  if (process.env.GRAPHIT_TEST_SCREENSHOTS) {
    await page.getByRole('button', { name: 'Run', exact: true }).waitFor()
    await page.getByRole('article').filter({ hasText: 'Check archive' }).click()
    await page.getByRole('group', { name: 'Needs', exact: true }).getByText(archive.target).waitFor()
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme })
      const path = join(process.env.GRAPHIT_TEST_SCREENSHOTS, 'build-dispatch-' + colorScheme + '.png')
      await page.screenshot({ path, animations: 'disabled' })
    }
  }
})
