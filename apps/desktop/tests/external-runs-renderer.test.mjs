// Run node tests/external-runs-renderer.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'
import { isolatedHost } from './external-mcp-host.mjs'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/renderer.tsx', import.meta.url))],
  bundle: true, write: false, outdir: '.', loader: { '.woff2': 'dataurl' },
})

async function editor(t, initial) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await installCanvas(page, {
    title: 'Notes',
    nodes: [
      { id: 'draft', title: 'Draft', instruction: 'Write notes.', x: 0, y: 0 },
      { id: 'review', title: 'Review', instruction: 'Review notes.', x: 414, y: 0 },
    ],
    edges: [{ source: 'draft', target: 'review' }],
  })
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.evaluate(async initial => {
    const session = initial ?? await window.graphit.load()
    const canvas = session.canvases[0]
    const other = structuredClone(canvas)
    other.id = 'other'
    other.graph.title = 'Other'
    session.canvases.push(other)
    session.tabs.push(other.id)
    window.graphit.connect = async () => session
    for (const name of ['onRunStarted', 'onRunStopping', 'onRunEnded', 'onProgress', 'onCanvasEdited']) {
      window.graphit[name] = callback => { window[name] = callback; return () => {} }
    }
    window.graphit.stop = async id => { window.stopped = id }
    window.run = {
      id: 'run', canvasId: canvas.id, dispatchId: 'current', graph: canvas.graph,
      mode: 'resume', status: 'running', nodes: [],
    }
    window.start = () => {
      window.onRunStarted(window.run, [{ nodeId: 'draft', status: 'completed', output: 'Saved draft' }])
      window.onProgress({ nodeId: 'review', status: 'running' }, canvas.id)
    }
  }, initial)
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const button = name => page.getByRole('button', { name, exact: true })
  await button(initial?.canvases[0].graph.nodes.some(node => node.pending) ? 'Accept canvas' : 'Run').waitFor()
  return { page, button, title: page.getByLabel('Canvas title', { exact: true }) }
}

test('desktop and MCP arrange, rename, undo and redo the same graph without an example action', async t => {
  const host = isolatedHost()
  const client = new Client({ name: 'editor', version: 'test' })
  t.after(async () => {
    await client.close()
    await host.close()
  })
  const { desktop } = host
  const { canvases: [{ id: canvasId, projectId, graph }] } = desktop.snapshot()
  graph.title = 'Review'
  graph.modelSettings = { model: 'selected' }
  graph.nodes[0].x = 700
  await desktop.save(graph, canvasId)
  const { page, button, title } = await editor(t, host.attachDesktop())
  async function click(name) {
    await page.evaluate(() => { window.saved = null })
    await button(name).click()
    return (await page.waitForFunction(() => window.saved)).jsonValue()
  }
  const arranged = await click('Clean graph')
  await button('Canvas menu').click()
  await button('Mark as done').waitFor()
  assert.equal(await button('Restore example').count(), 0)
  await button('Canvas menu').click()
  await title.fill('Revised')
  await page.waitForFunction(() => window.saved?.title === 'Revised')
  const renamed = await page.evaluate(() => window.saved)
  assert.deepEqual(renamed, { ...arranged, title: 'Revised' })
  assert.deepEqual(renamed.modelSettings, graph.modelSettings)
  assert.deepEqual(await click('Undo'), arranged)
  assert.deepEqual(await click('Undo'), graph)
  assert.deepEqual(await click('Redo'), arranged)
  assert.deepEqual(await click('Redo'), renamed)

  const server = host.server({ connectionId: 'editor', authorize: () => true })
  const [local, remote] = InMemoryTransport.createLinkedPair()
  await server.connect(local)
  await client.connect(remote)
  assert.ok(!(await client.listTools()).tools.some(tool => tool.name === 'graphit_restore_example'))
  async function check(name, expected, args) {
    const reply = await client.callTool({ name, arguments: { projectId, canvasId, ...args } })
    assert.ok(!reply.isError, JSON.stringify(reply.content))
    assert.deepEqual(reply.structuredContent.canvas.graph, expected)
    assert.deepEqual(desktop.snapshot().canvases[0].graph, expected)
  }
  await check('graphit_clean_graph', arranged)
  await check('graphit_rename_canvas', renamed, { title: renamed.title })
  await check('graphit_undo_graph', arranged)
  await check('graphit_undo_graph', graph)
  await check('graphit_redo_graph', arranged)
  await check('graphit_redo_graph', renamed)
})

test('a stale window recovers the saved graph and can keep typing, undo and redo', async t => {
  const host = isolatedHost()
  t.after(() => host.close())
  const { desktop, external } = host
  const session = host.attachDesktop()
  const { activeId: id } = session
  const { page, button, title } = await editor(t, session)
  await page.exposeFunction('saveDraft', desktop.save)
  await page.evaluate(() => { window.graphit.save = window.saveDraft })
  const events = []
  desktop.subscribe((channel, ...event) => {
    if (channel === 'canvas-edited') events.push(event)
  })
  // The renderer has not received these changes yet.
  await external.renameCanvas(id, 'Shared notes')
  const nodeId = session.canvases[0].graph.nodes[0].id
  await external.setNodeInputs(id, nodeId, { title: 'New task title' })
  const current = () => external.snapshot().canvases.find(canvas => canvas.id === id).graph
  const expected = current()
  await title.fill('Old draft')
  await page.getByRole('alert').filter({ hasText: 'canvas has changed' }).waitFor()
  assert.deepEqual(current(), expected)
  await page.evaluate(events => {
    for (const event of events) window.onCanvasEdited(...event)
  }, events)
  await button('New task title').waitFor()
  assert.equal(await title.inputValue(), expected.title)
  await title.press('End')
  await title.pressSequentially(' updated')
  const updated = { ...expected, title: expected.title + ' updated' }
  await t.waitFor(() => assert.deepEqual(current(), updated))
  await button('Undo').click()
  await t.waitFor(() => assert.deepEqual(current(), expected))
  await button('Redo').click()
  await t.waitFor(() => assert.deepEqual(current(), updated))
  assert.equal(await page.getByRole('alert').count(), 0)
})

test('a graph and its groups arrive together and deleted members return on Undo', async t => {
  const host = isolatedHost()
  t.after(() => host.close())
  const { desktop, external } = host
  const session = host.attachDesktop()
  const { activeId: id } = session
  const { page, button, title } = await editor(t, session)
  await page.exposeFunction('saveDraft', desktop.save)
  await page.evaluate(() => { window.graphit.save = window.saveDraft })
  const events = []
  desktop.subscribe((channel, ...event) => {
    if (channel === 'canvas-edited') events.push(event)
  })
  const receive = () => page.evaluate(events => {
    for (const event of events) window.onCanvasEdited(...event)
  }, events.splice(0))
  const current = () => external.snapshot().canvases.find(canvas => canvas.id === id)
  const replace = async (name, ids) => {
    const { graph } = current()
    graph.title = name
    await external.save(graph, id, [{ id: 'frame', collapsed: true, ids }])
    await receive()
    await button('Expand group').waitFor()
    assert.equal(await title.inputValue(), name)
  }
  await replace('Group docs', ['docs', 'structure'])
  assert.ok(!await button('Read the docs').isVisible())
  await replace('Group overview', ['overview', 'structure'])
  await button('Read the docs').waitFor()
  assert.ok(!await button('Write a brief').isVisible())
  await title.fill('Updated')
  await t.waitFor(() => assert.equal(current().graph.title, 'Updated'))
  const before = current()
  assert.deepEqual(before.groups[0].ids, ['overview', 'structure'])
  await external.editGraph(id, { kind: 'remove', nodeIds: ['structure'] })
  await receive()
  await button('Write a brief').waitFor()
  await button('Undo').click()
  await button('Expand group').waitFor()
  await t.waitFor(() => assert.deepEqual(current().groups, before.groups))
  assert.deepEqual(current().graph, before.graph)
})

test('a delayed desktop review reply cannot undo a subsequent external edit', async t => {
  const host = isolatedHost()
  t.after(() => host.close())
  const { desktop, external } = host
  const { projects: [{ id: projectId }] } = desktop.snapshot()
  const pending = await external.proposeCanvas(projectId, {
    title: 'Review', nodes: [{ id: 'write', title: 'Draft', instruction: 'Write a draft.' }], edges: [],
  })
  const { page, button } = await editor(t, {
    ...host.attachDesktop(), canvases: [pending], tabs: [pending.id], activeId: pending.id,
  })
  const edits = []
  desktop.subscribe((channel, ...args) => {
    if (channel === 'canvas-edited') edits.push(args)
  })
  await page.exposeFunction('saveDraft', desktop.save)
  await page.exposeFunction('reviewDraft', desktop.reviewCanvas)
  await page.evaluate(() => {
    window.graphit.save = window.saveDraft
    window.graphit.reviewCanvas = async (...args) => {
      const reviewed = await window.reviewDraft(...args)
      return new Promise(resolve => { window.finishReview = () => resolve(reviewed) })
    }
  })
  await button('Accept canvas').click()
  await page.waitForFunction(() => !!window.finishReview)
  await external.editGraph(pending.id, { kind: 'edit', nodeId: pending.graph.startId, title: 'Revised draft' })
  await page.evaluate(events => {
    for (const event of events) window.onCanvasEdited(...event)
    window.finishReview()
  }, edits)
  await button('Run').waitFor()
  assert.ok(await button('Revised draft').isVisible())
})

test('an external resume updates its own tab, honors the dispatch ID and keeps the saved parent', async t => {
  const { page, button, title } = await editor(t)
  await page.getByRole('tab', { name: 'Other' }).click()
  await page.evaluate(() => window.start())
  await page.getByRole('group', { name: 'Notes', exact: true }).getByTitle('Review running').waitFor()
  assert.equal(await title.inputValue(), 'Other')
  assert.ok(await button('Run').isEnabled())
  await page.getByRole('tab', { name: 'Notes' }).click()
  await button('Review').getByLabel('In progress').waitFor()
  await button('Draft').click()
  const result = page.getByRole('group', { name: 'Result', exact: true }).getByText('Saved draft', { exact: true })
  await result.waitFor()
  await page.evaluate(() => {
    window.onRunStopping('canvas', 'older')
    window.onRunEnded('canvas', 'older', 'Old error')
  })
  assert.ok(await button('Stop').isEnabled())
  assert.equal(await page.getByRole('alert').count(), 0)
  await page.evaluate(() => window.onRunStopping('canvas', 'current'))
  assert.ok(await button('Stopping').isDisabled())
  await page.evaluate(() => {
    window.onProgress({ nodeId: 'review', status: 'stopped' }, 'canvas')
    window.onRunEnded('canvas', 'current', undefined, { ...window.run, status: 'stopped' })
  })
  await button('Resume').waitFor()
  assert.ok(await result.isVisible())
})

test('a delayed local launch failure cannot release a newer external run or prevent desktop Stop', async t => {
  const { page, button } = await editor(t)
  await page.evaluate(() => {
    window.graphit.run = () => new Promise((_, reject) => { window.rejectLocal = reject })
  })
  await button('Run').click()
  await button('Stop').waitFor()
  await page.evaluate(() => {
    window.start()
    window.rejectLocal(new Error('This canvas is already running.'))
  })
  await button('Review').getByLabel('In progress').waitFor()
  await button('Stop').click()
  await button('Stopping').waitFor()
  assert.equal(await page.evaluate(() => window.stopped), 'canvas')
  assert.equal(await page.getByRole('alert').count(), 0)
})

test('an external checkpoint adds its new node without overwriting unsaved edits or selection', async t => {
  const { page, button, title } = await editor(t)
  await page.evaluate(() => { window.graphit.save = async () => { throw new Error('Write failed') } })
  await title.fill('Unsaved notes')
  await page.getByRole('alert').filter({ hasText: 'Write failed' }).waitFor()
  await button('Review').click()
  const inspector = page.getByRole('complementary', { name: 'Node' })
  await inspector.waitFor()
  await page.evaluate(() => {
    window.start()
    const graph = structuredClone(window.run.graph)
    graph.nodes.push({ id: 'extra', title: 'Checklist', instruction: 'Check', additionOf: 'review', x: 828, y: 0 })
    graph.edges.push({ source: 'review', target: 'extra' })
    window.onProgress({ nodeId: 'review', status: 'completed', output: 'Reviewed' }, 'canvas', graph)
    window.onRunEnded('canvas', 'current', undefined, { ...window.run, status: 'completed' })
  })
  await button('Checklist').waitFor()
  assert.equal(await title.inputValue(), 'Unsaved notes')
  assert.ok(await inspector.getByText('Reviewed', { exact: true }).isVisible())
})
