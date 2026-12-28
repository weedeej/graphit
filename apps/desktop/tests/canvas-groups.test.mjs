// Run node tests/canvas-groups.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

test('grouping preserves tasks, results, selection and distinct wires through collapse and expansion', async t => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('./canvas-groups.fixture.tsx', import.meta.url))],
    bundle: true, write: false, outdir: '.', jsx: 'automatic',
  })
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }))
  await page.goto('https://graphit.test/')
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const button = name => page.getByRole('button', { name, exact: true })
  const draft = button('draft')
  const review = button('review')
  const selected = page.locator('.react-flow__node.selected .task')
  const graph = () => page.evaluate(() => window.graph)
  const wires = () => page.locator('.react-flow__edge').evaluateAll(edges => Object.fromEntries(
    edges.map(edge => [edge.dataset.id, edge.querySelector('.react-flow__edge-path').getAttribute('d')]),
  ))

  await page.getByTestId('rf__edge-draft:review').waitFor()
  const original = await graph()
  const paths = await wires()
  const first = await draft.boundingBox()
  const second = await review.boundingBox()
  const results = ['draft Draft saved', 'review Review complete']
  assert.deepEqual(await selected.allInnerTexts(), results)
  await button('Group selected nodes').click()
  await button('Collapse group').waitFor()
  assert.deepEqual(await draft.boundingBox(), first)
  assert.deepEqual(await review.boundingBox(), second)

  await button('Collapse group').click()
  await button('Expand group').waitFor()
  assert.equal(await draft.isVisible(), false)
  assert.equal(await review.isVisible(), false)
  const collapsed = await wires()
  assert.deepEqual(Object.keys(collapsed).sort(), ['draft:finish', 'review:finish', 'start:draft', 'start:review'])
  assert.notEqual(collapsed['start:draft'], collapsed['start:review'])
  assert.notEqual(collapsed['draft:finish'], collapsed['review:finish'])
  // The paths converge at the outer tasks. Click each near its distinct group port.
  for (const id of Object.keys(collapsed)) {
    const point = await page.getByTestId('rf__edge-' + id).locator('.react-flow__edge-path').evaluate((path, incoming) => {
      const p = path.getPointAtLength(incoming ? path.getTotalLength() - 15 : 15).matrixTransform(path.getScreenCTM())
      return { x: p.x, y: p.y }
    }, id.startsWith('start:'))
    await page.mouse.click(point.x, point.y)
    assert.equal(await page.getByRole('status').innerText(), id.replace(':', ' to '))
  }
  assert.deepEqual(await graph(), original)

  await button('Expand group').click()
  await draft.waitFor()
  assert.deepEqual(await draft.boundingBox(), first)
  assert.deepEqual(await review.boundingBox(), second)
  assert.deepEqual(await selected.allInnerTexts(), results)
  assert.deepEqual(await wires(), paths)
  assert.deepEqual(await graph(), original)

  // Move the member defining the frame's origin. Its sibling should stay put.
  await draft.click()
  const x = first.x + first.width / 2
  const y = first.y + first.height / 2
  await page.mouse.move(x + 5, y)
  await page.mouse.down()
  await page.mouse.move(x, y) // Start the drag before measuring its displacement.
  await page.mouse.move(x - 40, y - 25, { steps: 5 })
  await page.mouse.up()
  const moved = { ...first, x: first.x - 40, y: first.y - 25 }
  assert.deepEqual(await draft.boundingBox(), moved)
  assert.deepEqual(await review.boundingBox(), second)
  await button('Collapse group').click()
  await button('Ungroup').click()
  await draft.waitFor()
  assert.deepEqual(await draft.boundingBox(), moved)
  assert.deepEqual(await review.boundingBox(), second)
  assert.deepEqual(await selected.allInnerTexts(), [results[0]])
  assert.deepEqual(Object.keys(await wires()).sort(), Object.keys(paths).sort())
  assert.equal(await button('Collapse group').isVisible(), false)
  assert.deepEqual(await page.evaluate(() => window.errors), [])
})
