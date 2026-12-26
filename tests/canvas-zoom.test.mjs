// Run node tests/canvas-zoom.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('./canvas-zoom.fixture.tsx', import.meta.url))],
  bundle: true, write: false, outdir: '.', jsx: 'automatic',
})

async function open(t) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  return page
}

for (const surface of ['canvas', 'minimap']) {
  test(surface + ' zoom restores card details, the reading position and connected ports', async t => {
    const page = await open(t)
    const draft = page.getByRole('button', { name: 'Draft', exact: true })
    const review = page.getByRole('button', { name: 'Review', exact: true })
    const instructions = review.getByText('Check references.')
    const log = review.getByRole('region', { name: 'Review activity' })
    const preview = draft.getByText('release.md', { exact: true })
    const percentage = async () => parseInt(await page.getByTitle('Actual size').innerText(), 10)
    const target = surface === 'canvas' ? page.getByRole('application') : page.getByTestId('rf__minimap')

    async function checkPreview() {
      const [card, instruction, result] = await Promise.all([
        draft.boundingBox(), draft.getByText('Write release notes.').boundingBox(), preview.boundingBox(),
      ])
      assert.ok(result && result.x >= card.x && result.x + result.width <= card.x + card.width)
      assert.ok(result.y >= instruction.y + instruction.height && result.y + result.height <= card.y + card.height,
        'The last line of the preview fits below the instruction inside Draft')
    }

    async function checkConnection() {
      // The wire rises from Draft's output to Review's input.
      const [output, input, wire] = await Promise.all([
        draft.getByTitle('Drag to connect').boundingBox(), review.getByTitle('Input').boundingBox(),
        page.getByLabel('Edge from draft to review').boundingBox(),
      ])
      assert.ok(wire.y >= input.y && wire.y <= input.y + input.height)
      assert.ok(wire.y + wire.height >= output.y && wire.y + wire.height <= output.y + output.height)
      assert.ok(Math.abs(wire.x - (output.x + output.width)) < output.width)
      assert.ok(Math.abs(wire.x + wire.width - input.x) < input.width)
    }

    async function header(node, name, status) {
      const card = await node.boundingBox()
      const title = await node.getByRole('heading', { name }).boundingBox()
      const state = await node.getByLabel(status).boundingBox()
      for (const box of [title, state]) {
        assert.ok(box && box.x >= card.x && box.x + box.width <= card.x + card.width, name + ' header fits horizontally')
        assert.ok(box.y >= card.y && box.y + box.height <= card.y + card.height, name + ' header fits vertically')
      }
      return { width: card.width, title: title.height / card.width, state: state.width / card.width }
    }

    async function checkHeaders() {
      assert.ok(await instructions.isVisible(), 'Running node instructions stay visible')
      assert.ok(await draft.getByText('Write release notes.').isVisible(), 'Completed node instructions stay visible')
      await header(review, 'Review', 'In progress')
      return header(draft, 'Draft', 'Completed')
    }

    await log.waitFor()
    await preview.waitFor()
    await instructions.waitFor()
    await t.waitFor(checkPreview)
    await t.waitFor(checkConnection)
    const initial = await checkHeaders()
    const paused = await log.evaluate(element => new Promise(resolve => {
      if (!element.scrollTop) return resolve(0)
      element.addEventListener('scroll', () => resolve(element.scrollTop), { once: true })
      element.scrollTop /= 2
    }))
    assert.ok(paused > 0)

    // Traverse the visible levels without fixing the transition zoom percentages.
    async function wheel(delta) {
      const before = await percentage()
      await page.mouse.wheel(0, delta)
      // Each outward step must reach a smaller positive percentage, even at the limit.
      await t.waitFor(async () => {
        const after = await percentage()
        assert.ok(after > 0 && (delta > 0 ? after < before : after > before), 'Zoom stalled at ' + before + '%')
      })
    }
    await target.hover()
    let turns = 0
    const step = 60
    let distant = initial
    while (await log.isVisible() || distant.title <= initial.title || distant.state <= initial.state) {
      await wheel(step)
      distant = await checkHeaders()
      turns++
    }
    assert.equal(await log.isVisible(), false)
    assert.equal(await preview.isVisible(), false)
    assert.ok(distant.width < initial.width)
    assert.ok(distant.title > initial.title && distant.state > initial.state)
    await t.waitFor(checkConnection)
    await page.evaluate(() => window.appendActivity('References checked.'))

    let sawInstructionsOnly = false
    for (let i = 0; i < turns; i++) {
      await wheel(-step)
      assert.ok(await instructions.isVisible())
      if (!await log.isVisible()) {
        sawInstructionsOnly = true
        assert.equal(await preview.isVisible(), false)
        await t.waitFor(checkConnection)
      }
    }
    assert.ok(sawInstructionsOnly, 'Instructions remain visible before the log and preview return')
    assert.ok(await instructions.isVisible())
    assert.ok(await preview.isVisible())
    await t.waitFor(checkPreview)
    await log.getByText('References checked.').waitFor()
    assert.equal(await log.evaluate(element => element.scrollTop), paused)
    await t.waitFor(checkConnection)

    if (surface === 'minimap') {
      // Once the reader returns to the end, keep following even while hidden.
      const atBottom = async () => assert.ok(await log.evaluate(element =>
        element.scrollTop + element.clientHeight === element.scrollHeight))
      await log.press('End')
      await t.waitFor(atBottom)
      const previousBottom = await log.evaluate(element => element.scrollTop)
      await target.hover()
      const pageHeight = (await page.getByRole('application').boundingBox()).height
      await wheel(pageHeight)
      await log.waitFor({ state: 'hidden' })
      const overview = await checkHeaders()
      assert.ok(overview.width < distant.width)
      assert.equal(await instructions.isVisible(), true)
      assert.equal(await preview.isVisible(), false)
      await t.waitFor(checkConnection)
      await page.evaluate(() => window.appendActivity('Preparing summary.'))
      await wheel(-pageHeight)
      await log.getByText('Preparing summary.').waitFor()
      await t.waitFor(atBottom)
      await t.waitFor(checkPreview)
      await t.waitFor(checkConnection)
      assert.ok(await log.evaluate(element => element.scrollTop) > previousBottom)
    }
  })
}
