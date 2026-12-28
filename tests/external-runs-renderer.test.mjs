// Run node tests/external-runs-renderer.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/renderer.tsx', import.meta.url))],
  bundle: true, write: false, outdir: '.', loader: { '.woff2': 'dataurl' },
})

async function editor(t) {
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
  await page.evaluate(async () => {
    const session = await window.graphit.load()
    const canvas = session.canvases[0]
    const other = structuredClone(canvas)
    other.id = 'other'
    other.graph.title = 'Other'
    session.canvases.push(other)
    session.tabs.push(other.id)
    window.graphit.connect = async () => session
    for (const name of ['onRunStarted', 'onRunStopping', 'onRunEnded', 'onProgress']) {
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
  })
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const button = name => page.getByRole('button', { name, exact: true })
  await button('Run').waitFor()
  return { page, button, title: page.getByLabel('Canvas title', { exact: true }) }
}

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
