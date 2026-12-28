// Run node tests/canvas-minimap.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('./canvas-minimap.fixture.tsx', import.meta.url))],
  bundle: true, write: false, outdir: '.', jsx: 'automatic',
})

async function open(t) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ colorScheme: 'light' })
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const map = page.getByTestId('rf__minimap')
  await map.waitFor()
  return { page, map }
}

test('the minimap mirrors task positions, execution colors and collapsed groups in both themes', async t => {
  const { page, map } = await open(t)
  const click = name => page.getByRole('button', { name }).click()

  // At actual size the canvas positions and SVG coordinates should match, even for offscreen tasks.
  async function checkNodes(count) {
    await page.waitForFunction(n => document.querySelectorAll('.react-flow__minimap-node').length === n, count)
    const visible = await page.locator('.react-flow__node').evaluateAll(nodes => {
      const canvas = document.querySelector('.canvas').getBoundingClientRect()
      return nodes.map(node => {
        const { x, y, width, height } = node.getBoundingClientRect()
        const task = node.querySelector('.task')
        return { x: x - canvas.x, y: y - canvas.y, width, height, color: task && getComputedStyle(task).color }
      })
    })
    const markers = await map.locator('.react-flow__minimap-node').evaluateAll(nodes => nodes.map(node => {
      const { x, y, width, height } = node.getBBox()
      return { x, y, width, height, fill: getComputedStyle(node).fill }
    }))
    assert.equal(visible.length, count)
    for (const { x, y, width, height, color } of visible) {
      const marker = markers.find(m => m.x === x && m.y === y)
      assert.ok(marker, 'Missing marker at ' + [x, y])
      assert.deepEqual([marker.width, marker.height], [width, height])
      if (color) assert.equal(marker.fill, color)
    }
  }

  await checkNodes(4)
  await click('Group selected nodes')
  await checkNodes(5)
  await click('Fail review')
  await page.locator('.task.failed').waitFor()
  await checkNodes(5)
  await page.emulateMedia({ colorScheme: 'dark' })
  await checkNodes(5)
  await click('Collapse group')
  await checkNodes(3)
  await click('Expand group')
  await checkNodes(5)
})

test('the minimap stays clear of the toolbar and panels and tracks drag and wheel navigation', async t => {
  const { page, map } = await open(t)
  const box = await map.boundingBox()
  const canvas = await page.locator('.canvas').boundingBox()
  const toolbar = await page.locator('.toolbar').boundingBox()
  assert.ok(box.x >= canvas.x && box.x + box.width <= canvas.x + canvas.width)
  assert.ok(box.y >= canvas.y && box.y + box.height <= toolbar.y)

  const masked = x => map.evaluate((element, point) =>
    element.querySelector('.react-flow__minimap-mask').isPointInFill(point), { x, y: canvas.height / 2 })
  assert.equal(await masked(canvas.width / 2), false)
  const draft = page.getByText('Draft')
  const before = await draft.boundingBox()
  const y = box.y + box.height / 2
  await page.mouse.move(box.x + box.width / 4, y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 3 / 4, y, { steps: 5 })
  await page.mouse.up()
  const panned = await draft.boundingBox()
  assert.ok(panned.x < before.x)
  assert.equal(panned.width, before.width)
  assert.equal(await masked(canvas.width / 2), true)

  // Zooming in should put the previous viewport's left edge outside the new viewport.
  const left = before.x - panned.x + 1
  assert.equal(await masked(left), false)
  await page.mouse.wheel(0, -120)
  await page.waitForFunction(width => document.querySelector('.task').getBoundingClientRect().width > width, before.width)
  assert.equal(await masked(left), true)
})
