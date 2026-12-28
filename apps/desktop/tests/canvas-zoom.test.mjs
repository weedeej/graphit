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

test('a wide canvas keeps zoom at bottom left, actions centered and the minimap at bottom right', async t => {
  const page = await open(t)
  const button = name => page.getByRole('button', { name, exact: true }).boundingBox()
  await t.waitFor(async () => {
    const [canvas, zoom, fit, undo, add, map] = await Promise.all([
      page.getByRole('application').boundingBox(), button('Zoom out'), button('Fit graph'),
      button('Undo'), button('Add node'), page.getByTestId('rf__minimap').boundingBox(),
    ])
    const middle = canvas.x + canvas.width / 2
    assert.ok(zoom.x >= canvas.x && zoom.x - canvas.x < undo.x - (fit.x + fit.width))
    assert.ok(undo.x < middle && add.x + add.width > middle)
    assert.ok(add.x + add.width < map.x && map.x + map.width <= canvas.x + canvas.width)
    for (const box of [zoom, fit, undo, add, map]) {
      assert.ok(box.y > canvas.y + canvas.height / 2 && box.y + box.height <= canvas.y + canvas.height)
    }
  })
})

for (const surface of ['canvas', 'minimap']) {
  test(surface + ' zoom keeps live logs, the reading position and ports visible as result details change', async t => {
    const page = await open(t)
    const draft = page.getByRole('button', { name: 'Draft', exact: true })
    const review = page.getByRole('button', { name: 'Review', exact: true })
    const draftInstructions = draft.getByText('Write release notes.')
    const instructions = review.getByText('Check references.')
    const log = review.getByRole('region', { name: 'Review activity' })
    const preview = draft.getByText('release.md', { exact: true })
    const percentage = async () => parseInt(await page.getByTitle('Actual size').innerText(), 10)
    const target = surface === 'canvas' ? page.getByRole('application') : page.getByTestId('rf__minimap')

    async function checkPreview() {
      const [card, instruction, output, result] = await Promise.all([
        draft.boundingBox(), draftInstructions.boundingBox(), draft.locator('.node-result-preview').boundingBox(), preview.boundingBox(),
      ])
      const lines = await draftInstructions.evaluate(element => {
        const range = document.createRange()
        range.selectNodeContents(element)
        const box = element.getBoundingClientRect()
        return [...range.getClientRects()].filter(line => line.width && line.top < box.bottom)
          .map(line => ({ top: line.top, bottom: line.bottom }))
      })
      assert.equal(new Set(lines.map(line => line.top)).size, 3, 'Draft shows three lines of its own instructions')
      assert.ok(lines.every(line => line.bottom <= instruction.y + instruction.height), 'No instruction line is cut off')
      assert.ok(output.y >= instruction.y + instruction.height && result.y + result.height <= output.y + output.height,
        'The preview does not overlap the instructions or clip its last line')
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

    async function header(node, name, status, text) {
      const card = await node.boundingBox()
      const icon = await node.locator('.task-icon svg').boundingBox()
      const title = await node.getByRole('heading', { name }).boundingBox()
      const state = await node.getByLabel(status).boundingBox()
      const instruction = await text.boundingBox()
      for (const box of [icon, title, state]) {
        assert.ok(box && box.x >= card.x && box.x + box.width <= card.x + card.width, name + ' header fits horizontally')
        assert.ok(box.y >= card.y && box.y + box.height <= card.y + card.height, name + ' header fits vertically')
      }
      assert.ok(icon.x + icon.width <= title.x && icon.y < title.y + title.height && title.y < icon.y + icon.height,
        name + ' icon sits beside its title')
      assert.ok(title.y + title.height <= instruction.y, name + ' instructions sit below the title')
      assert.ok(icon.x + icon.width <= instruction.x || icon.y + icon.height <= instruction.y, name + ' icon clears instructions')
      assert.ok(instruction.y + instruction.height <= card.y + card.height, name + ' instructions fit inside the card')
      return { width: card.width, title: title.height / card.width, state: state.width / card.width }
    }

    async function checkCards() {
      assert.ok(await instructions.isVisible(), 'Running node instructions stay visible')
      assert.ok(await draftInstructions.isVisible(), 'Completed node instructions stay visible')
      await header(review, 'Review', 'In progress', instructions)
      assert.ok(await log.isVisible(), 'The live log stays visible')
      const [notes, feed, card, entry] = await Promise.all([
        instructions.boundingBox(), log.boundingBox(), review.boundingBox(), log.getByText('Checking reference 1', { exact: true }).boundingBox(),
      ])
      assert.ok(feed.y >= notes.y + notes.height && feed.y + feed.height <= card.y + card.height)
      assert.ok(feed.height >= entry.height, 'At least one entry fits below the instructions')
      return header(draft, 'Draft', 'Completed', draftInstructions)
    }

    await log.waitFor()
    await preview.waitFor()
    await instructions.waitFor()
    await t.waitFor(checkPreview)
    await t.waitFor(checkConnection)
    const initial = await checkCards()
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
    while (await preview.isVisible() || distant.title <= initial.title || distant.state <= initial.state) {
      await wheel(step)
      distant = await checkCards()
      turns++
    }
    assert.equal(await preview.isVisible(), false)
    assert.ok(distant.width < initial.width)
    assert.ok(distant.title > initial.title && distant.state > initial.state)
    await t.waitFor(checkConnection)
    await page.evaluate(() => window.appendActivity('References checked.'))
    await log.getByText('References checked.').waitFor()
    assert.equal(await log.evaluate(element => element.scrollTop), paused)

    let sawHiddenResult = false
    for (let i = 0; i < turns; i++) {
      await wheel(-step)
      await checkCards()
      if (!await preview.isVisible()) {
        sawHiddenResult = true
        await t.waitFor(checkConnection)
      }
    }
    assert.ok(sawHiddenResult, 'Instructions and live activity stay visible before the result returns')
    assert.ok(await instructions.isVisible())
    assert.ok(await preview.isVisible())
    await t.waitFor(checkPreview)
    await log.getByText('References checked.').waitFor()
    assert.equal(await log.evaluate(element => element.scrollTop), paused)
    await t.waitFor(checkConnection)

    if (surface === 'minimap') {
      // Once the reader returns to the end, keep following through overview.
      const atBottom = async () => assert.ok(await log.evaluate(element =>
        element.scrollTop + element.clientHeight === element.scrollHeight))
      await log.press('End')
      await t.waitFor(atBottom)
      const previousBottom = await log.evaluate(element => element.scrollTop)
      await target.hover()
      const pageHeight = (await page.getByRole('application').boundingBox()).height
      await wheel(pageHeight)
      const overview = await checkCards()
      assert.ok(overview.width < distant.width)
      assert.equal(await instructions.isVisible(), true)
      assert.equal(await preview.isVisible(), false)
      await t.waitFor(checkConnection)
      await page.evaluate(() => window.appendActivity('Preparing summary.'))
      await log.getByText('Preparing summary.').waitFor()
      await t.waitFor(atBottom)
      await wheel(-pageHeight)
      await t.waitFor(atBottom)
      await t.waitFor(checkPreview)
      await t.waitFor(checkConnection)
      await page.evaluate(() => window.appendActivity('Summary ready.'))
      await t.waitFor(atBottom)
      assert.ok(await log.evaluate(element => element.scrollTop) > previousBottom)

      // A taller log can momentarily show the end even if the reader
      // paused near it. Preserve that position when the next entry arrives.
      await wheel(pageHeight)
      await t.waitFor(atBottom)
      const nearEnd = await log.evaluate(element => new Promise(resolve => {
        element.addEventListener('scroll', () => resolve(element.scrollTop), { once: true })
        element.scrollTop -= 4
      }))
      await wheel(-pageHeight)
      await t.waitFor(atBottom)
      await page.evaluate(() => window.appendActivity('Review complete.'))
      await log.getByText('Review complete.').waitFor()
      assert.equal(await log.evaluate(element => element.scrollTop), nearEnd)
    }
  })
}
