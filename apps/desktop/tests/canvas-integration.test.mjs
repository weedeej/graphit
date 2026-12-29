// Run node tests/canvas-integration.test.mjs with Playwright Chromium installed.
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

const need = { kind: 'artifact', target: 'preview.js', producerIds: ['plan'], reason: 'Check the built preview.' }
const graph = {
  title: 'Preview',
  nodes: [
    { id: 'plan', title: 'Plan', instruction: 'Plan the preview.', x: 0, y: 128 },
    { id: 'draft', title: 'Draft', instruction: 'Draft release notes.', x: 414, y: 0 },
    { id: 'review', title: 'Review', instruction: 'Review the preview.', x: 414, y: 256, needs: [need] },
    { id: 'publish', title: 'Publish', instruction: 'Publish the preview.', x: 828, y: 128 },
  ],
  edges: [
    { source: 'plan', target: 'draft' }, { source: 'plan', target: 'review' },
    { source: 'draft', target: 'publish' }, { source: 'review', target: 'publish' },
  ],
}

async function groupedCanvas(t) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  // Keep the graph at actual size with both sidebar and inspector open.
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
  await installCanvas(page, graph)
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.evaluate(need => {
    window.graphit.connect = async () => {
      const session = await window.graphit.load()
      const canvas = session.canvases[0]
      canvas.progress = [{ nodeId: 'plan', status: 'completed' }]
      canvas.run = {
        graph: canvas.graph, status: 'failed',
        buildDecisions: [{ childId: 'review', need, state: 'failed', reason: 'Preview bundle missing.' }],
      }
      return session
    }
  }, need)
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const button = name => page.getByRole('button', { name, exact: true })
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const map = page.getByTestId('rf__minimap')
  const draft = button('Draft')
  const review = button('Review')
  await map.waitFor()
  const first = await draft.boundingBox()
  const second = await review.boundingBox()
  await page.mouse.move(first.x - 20, first.y - 20)
  await page.mouse.down()
  await page.mouse.move(second.x + second.width + 20, second.y + second.height + 20, { steps: 5 })
  await page.mouse.up()
  await button('Group selected nodes').click()
  await button('Collapse group').waitFor()
  assert.equal(await inspector.isVisible(), false)
  assert.deepEqual(await draft.boundingBox(), first)
  assert.deepEqual(await review.boundingBox(), second)
  return { page, button, map, inspector, draft, review }
}

test('a grouped drag saves absolute positions and minimap zoom persists when the inspector closes', async t => {
  const { page, button, map, inspector, draft, review } = await groupedCanvas(t)
  const markers = map.locator('.react-flow__minimap-node')
  await draft.click()
  assert.equal(await inspector.getByLabel('Instructions').inputValue(), 'Draft release notes.')
  const first = await draft.boundingBox()
  const second = await review.boundingBox()
  const x = first.x + first.width / 2
  const y = first.y + first.height / 2
  await page.mouse.move(x + 5, y)
  await page.mouse.down()
  await page.mouse.move(x, y) // Begin the drag before measuring the displacement.
  await page.mouse.move(x - 40, y - 25, { steps: 5 })
  await page.mouse.up()
  const moved = { ...first, x: first.x - 40, y: first.y - 25 }
  assert.deepEqual(await draft.boundingBox(), moved)
  assert.deepEqual(await review.boundingBox(), second)
  assert.deepEqual(await page.evaluate(() => window.saved), {
    ...graph, nodes: graph.nodes.map(n => n.id === 'draft' ? { ...n, x: n.x - 40, y: n.y - 25 } : n),
  })

  await button('Collapse group').click()
  await button('Expand group').waitFor()
  assert.equal(await draft.isVisible(), false)
  assert.equal(await review.isVisible(), false)
  await t.waitFor(async () => assert.equal(await markers.count(), 3))
  await button('Expand group').click()
  await t.waitFor(async () => assert.equal(await markers.count(), 5))
  assert.deepEqual(await draft.boundingBox(), moved)
  assert.deepEqual(await review.boundingBox(), second)

  const instructions = draft.getByText('Draft release notes.')
  await instructions.waitFor()
  await map.hover()
  await page.mouse.wheel(0, (await page.getByRole('application').boundingBox()).height)
  await t.waitFor(async () => assert.ok((await draft.boundingBox()).width < moved.width))
  assert.ok(await instructions.isVisible())
  const zoomed = await draft.boundingBox()
  assert.ok(zoomed.width < moved.width)
  await inspector.getByRole('button', { name: 'Close' }).click()
  await inspector.waitFor({ state: 'hidden' })
  assert.deepEqual(await draft.boundingBox(), zoomed)
  await button('Fit graph').click()
  await t.waitFor(async () => assert.ok((await draft.boundingBox()).width > zoomed.width))
  assert.ok(await instructions.isVisible())
})

test('incoming connections share one filled arrow and animate only while their dependent runs', async t => {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ reducedMotion: 'no-preference' })
  // Align Plan and Draft while the two branches still converge on Publish.
  const nodes = graph.nodes.map(node => node.id === 'plan' ? { ...node, y: 0 } : node)
  await installCanvas(page, { ...graph, nodes }, [[
    { nodeId: 'plan', status: 'completed' }, { nodeId: 'draft', status: 'completed' },
    { nodeId: 'review', status: 'completed' }, { nodeId: 'publish', status: 'running' }, 'pause',
    { nodeId: 'publish', status: 'completed' },
  ]])
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  await page.getByLabel('Edge from plan to draft').click()
  await page.getByRole('button', { name: 'Remove connection' }).waitFor()
  const wires = page.getByLabel(/^Edge from (draft|review) to publish$/).locator('.react-flow__edge-path')
  const check = (color, running) => t.waitFor(async () => {
    const states = await wires.evaluateAll((paths, color) => paths.map(path => {
      const style = getComputedStyle(path)
      const arrow = path.parentNode.querySelector('.wire-arrow')
      const probe = document.createElementNS(path.namespaceURI, 'path')
      probe.style.stroke = 'var(' + color + ')'
      path.parentNode.append(probe)
      const expected = getComputedStyle(probe).stroke
      probe.remove()
      const end = path.getPointAtLength(path.getTotalLength()).matrixTransform(path.getScreenCTM())
      const [tip, upper, lower] = [...arrow.points].map(point => point.matrixTransform(arrow.getScreenCTM()))
        .sort((a, b) => b.x - a.x || a.y - b.y)
      return {
        x: tip.x, y: tip.y,
        right: tip.x > upper.x && upper.y < tip.y && lower.y > tip.y && tip.x === end.x && tip.y === end.y,
        line: style.stroke === expected,
        arrow: getComputedStyle(arrow).fill === expected,
        dashed: style.strokeDasharray !== 'none',
        moving: path.getAnimations().some(animation => animation.effect.getComputedTiming().iterations === Infinity),
      }
    }), color)
    assert.equal(states.length, 2)
    const { x, y } = states[0]
    for (const state of states) {
      assert.deepEqual(state, { x, y, right: true, line: true, arrow: true, dashed: running, moving: running })
    }
  })
  const run = page.getByRole('button', { name: 'Run', exact: true })
  await check('--wire', false)
  await run.click()
  await check('--focus', true)
  await page.evaluate(() => window.finishRun())
  await run.waitFor()
  await check('--green', false)
})

test('a collapsed connection keeps its indicator, deletion guard and dependency trace', async t => {
  const { page, button, inspector, review } = await groupedCanvas(t)
  const failure = page.getByRole('img', { name: 'Build failed for Review' })
  const path = id => page.getByTestId('rf__edge-' + id).locator('.react-flow__edge-path')
  const stroke = id => path(id).evaluate(edge => parseFloat(getComputedStyle(edge).strokeWidth))
  await button('Collapse group').click()
  await button('Expand group').waitFor()
  const original = await stroke('plan:review')
  await failure.hover()
  await page.getByRole('tooltip').getByText('Preview bundle missing.').waitFor()
  await failure.click()
  const remove = button('Remove connection')
  const mark = await failure.boundingBox()
  assert.ok((await remove.boundingBox()).y >= mark.y + mark.height)
  await remove.click()
  await page.getByRole('alert').filter({ hasText: /needs.*producer/ }).waitFor()
  await inspector.getByText(need.reason).waitFor()
  assert.equal(await page.evaluate(() => window.saved), undefined)
  assert.ok(await failure.isVisible())
  assert.ok(await stroke('plan:review') > original)
  assert.ok(await stroke('plan:review') > await stroke('plan:draft'))
  await button('Expand group').click()
  await review.waitFor()
  assert.ok(await failure.isVisible())
  assert.ok(await stroke('plan:review') > original)
  assert.equal(await inspector.getByLabel('Instructions').inputValue(), 'Review the preview.')
})

test('redoing Add node keeps the restored card visible and clear of the canvas controls', async t => {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
  // Both central positions are occupied, so Add node places the card below them.
  const modelSettings = { model: 'canvas', effort: 'high' }
  await installCanvas(page, { ...graph, modelSettings })
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.evaluate(() => localStorage.setItem('graphit.modelSettings.project', JSON.stringify({ model: 'legacy' })))
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const button = name => page.getByRole('button', { name, exact: true })
  const card = button('Untitled node')
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const map = page.getByTestId('rf__minimap')
  await map.waitFor()
  await button('Add node').click()
  await card.waitFor()
  await inspector.waitFor()
  const added = await page.evaluate(() => window.saved)
  assert.deepEqual(added.modelSettings, modelSettings)
  assert.equal(added.nodes.at(-1).modelSettings, undefined)
  assert.equal(added.nodes.at(-1).inheritedModelSettings, undefined)
  await button('Undo').click()
  await card.waitFor({ state: 'hidden' })
  await inspector.waitFor({ state: 'hidden' })
  assert.deepEqual(await page.evaluate(() => window.saved), { ...graph, modelSettings })
  await button('Redo').click()
  await card.waitFor()
  assert.deepEqual(await page.evaluate(() => window.saved), added)
  const [node, canvas, toolbar, zoom, minimap] = await Promise.all([
    card.boundingBox(), page.getByRole('application').boundingBox(), page.locator('.toolbar').boundingBox(),
    page.locator('.zoom').boundingBox(), map.boundingBox(),
  ])
  assert.ok(node.x >= canvas.x && node.x + node.width <= canvas.x + canvas.width)
  assert.ok(node.y >= canvas.y && node.y + node.height <= canvas.y + canvas.height)
  for (const [name, control] of Object.entries({ toolbar, zoom, minimap })) {
    assert.ok(node.x + node.width <= control.x || control.x + control.width <= node.x ||
      node.y + node.height <= control.y || control.y + control.height <= node.y,
      'The restored card overlaps the ' + name)
  }
})

test('double-clicking Accept canvas with a saved result does not restart execution', async t => {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
  await installCanvas(page, { ...graph, nodes: graph.nodes.map(n => n.id === 'draft' ? { ...n, pending: true } : n) })
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.evaluate(async accepted => {
    const [canvas] = (await window.graphit.load()).canvases
    canvas.progress = [{ nodeId: 'plan', status: 'completed', output: 'Preview planned.' }]
    window.graphit.reviewCanvas = async () => ({ ...canvas, graph: accepted })
    window.runs = []
    window.graphit.run = async (graph, id, mode) => { window.runs.push(mode) }
  }, graph)
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })

  // Run from Start Node replaces the check mark between clicks when Resume is available.
  await page.getByRole('button', { name: 'Accept canvas' }).locator('svg').dblclick({ delay: 90 })
  assert.deepEqual(await page.evaluate(() => window.runs), [])
  await page.getByRole('button', { name: 'Resume' }).waitFor()
  await page.getByTitle('Run from Start Node').click()
  assert.deepEqual(await page.evaluate(() => window.runs), ['run'])
})
