// Run node tests/restart-status.test.mjs with GRAPHIT_TEST_DIST pointing to the renderer.
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

const source = { kind: 'source', producerIds: ['draft'], reason: 'Read the source.' }
const artifact = { kind: 'artifact', target: 'desktop', producerIds: ['draft'], reason: 'Inspect the bundle.' }
const runtime = { kind: 'runtime', target: 'preview', producerIds: ['review', 'bundle'], reason: 'Exercise the preview.' }
const nodes = [
  { id: 'draft', title: 'Draft', instruction: 'Update the preview.', x: 0, y: 128 },
  { id: 'review', title: 'Review source', instruction: source.reason, needs: [source], x: 414, y: 0 },
  { id: 'bundle', title: 'Inspect bundle', instruction: artifact.reason, needs: [artifact], x: 414, y: 256 },
  { id: 'test', title: 'Test preview', instruction: runtime.reason, needs: [runtime], x: 828, y: 128 },
]
const edges = nodes.flatMap(node => node.needs?.[0].producerIds.map(source => ({ source, target: node.id })) ?? [])
const plain = { childId: 'review', need: source, state: 'satisfied', reason: 'Only source is required.' }
const required = { childId: 'bundle', need: artifact, state: 'build', reason: 'The bundle is out of date.' }
const anticipated = { childId: 'test', need: runtime, state: 'anticipated', reason: 'Preview is not loaded.' }
const build = { target: 'desktop', inputKey: 'snapshot', path: 'interim', packaged: false, capabilities: ['preview'] }
const verified = { ...required, state: 'satisfied', reason: 'The bundle is current.', build }
const confirmed = { ...anticipated, state: 'confirmed', reason: 'The replacement provides preview.', build }
const restarting = { ...confirmed, state: 'restarting', reason: 'Starting the verified replacement runtime.' }

async function editor(t, colorScheme) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ colorScheme, reducedMotion: 'no-preference' })
  await installCanvas(page, { title: 'Preview checks', nodes, edges })
  await page.addInitScript(() => {
    let publish
    window.graphit.onBuildDecisions = callback => { publish = callback; return () => {} }
    window.graphit.run = (graph, canvasId) => {
      const dispatchId = crypto.randomUUID()
      let first = true
      window.updateDecisions = (buildDecisions, status = 'running') => {
        publish({ canvasId, dispatchId, status, buildDecisions, ...(first && { graph }) })
        first = false
      }
      window.graphit.stop = async () => {
        window.updateDecisions([], 'stopped')
        window.finishRun()
      }
      return new Promise(resolve => { window.finishRun = resolve })
    }
  })
  await page.goto(pathToFileURL(resolve(process.env.GRAPHIT_TEST_DIST || 'dist', 'index.html')).href)
  const button = name => page.getByRole('button', { name, exact: true })
  const icon = name => page.getByRole('img', { name, exact: true })
  const markers = page.getByRole('img', { name: /^(Build|Restart|Runtime)/ })
  const tooltip = page.getByRole('tooltip')
  const active = icon('Restarting for Test preview')
  const update = (decision, bundle = verified) =>
    page.evaluate(decisions => window.updateDecisions(decisions), [plain, bundle, decision])
  async function checkTooltip(marker, reason) {
    await tooltip.filter({ hasText: reason }).waitFor()
    assert.match(await tooltip.innerText(), /Test preview/)
    await t.waitFor(async () => {
      const target = await marker.boundingBox()
      const box = await tooltip.boundingBox()
      const center = target.x + target.width / 2
      assert.ok(box.x <= center && center <= box.x + box.width, 'The tooltip aligns with the marker')
      assert.ok(box.y + box.height <= target.y || box.y >= target.y + target.height, 'The marker stays visible')
    })
  }
  async function start() {
    await button('Run').click()
    await button('Stop').waitFor()
    await button('Activity').click()
    assert.equal(await markers.count(), 0, 'Declarations alone do not signal a build or restart')
  }
  return { page, button, icon, markers, tooltip, active, update, start, checkTooltip }
}

const moving = marker => marker.evaluate(element => element.getAnimations({ subtree: true })
  .some(animation => animation.playState === 'running'))

for (const colorScheme of ['light', 'dark']) {
  test(`${colorScheme} connections show the build and a single shared restart until satisfied`, async t => {
    const { page, button, icon, markers, tooltip, active, update, start, checkTooltip } = await editor(t, colorScheme)
    const colors = marker => marker.evaluate(element => {
      const { color, backgroundColor } = getComputedStyle(element)
      return [color, backgroundColor]
    })
    async function capture(state) {
      const directory = process.env.GRAPHIT_TEST_SCREENSHOTS
      if (directory) await page.screenshot({ path: join(directory, `restart-${state}-${colorScheme}.png`) })
    }

    await start()
    await update(anticipated, required)
    const hammer = icon('Build required for Inspect bundle')
    const outline = icon('Restart anticipated for Test preview')
    await hammer.waitFor()
    await outline.waitFor()
    assert.equal(await markers.count(), 2)
    const draft = await button('Draft').boundingBox()
    const bundle = await button('Inspect bundle').boundingBox()
    const child = await button('Test preview').boundingBox()
    const requiredBox = await hammer.boundingBox()
    const restartBox = await outline.boundingBox()
    assert.ok(requiredBox.x > draft.x + draft.width && requiredBox.x < bundle.x && requiredBox.y > draft.y)
    assert.ok(restartBox.x > bundle.x + bundle.width && restartBox.x < child.x)
    const [ink, background] = await colors(outline)
    assert.notEqual(ink, background)
    assert.equal(await moving(outline), false)
    await outline.hover()
    await checkTooltip(outline, anticipated.reason)
    await capture('anticipated')
    await button('Draft').hover()
    await tooltip.waitFor({ state: 'hidden' })

    await update(confirmed)
    const filled = icon('Restart confirmed for Test preview')
    await filled.waitFor()
    assert.equal(await markers.count(), 1)
    assert.deepEqual(await colors(filled), [background, ink])
    assert.equal(await moving(filled), false)
    await filled.focus()
    await checkTooltip(filled, confirmed.reason)
    await capture('confirmed')
    await page.keyboard.press('Tab')
    await tooltip.waitFor({ state: 'hidden' })

    await update(restarting)
    await t.waitFor(async () => assert.ok(await moving(active)))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await t.waitFor(async () => assert.equal(await moving(active), false))
    assert.ok(await active.isVisible())
    await update({ ...anticipated, state: 'satisfied', reason: 'Preview is loaded.' })
    await markers.waitFor({ state: 'hidden' })
    await page.evaluate(() => window.finishRun())
  })
}

test('Stop clears an active restart and a failed restart leaves a stationary diagnostic', async t => {
  const { page, button, icon, markers, active, update, start, checkTooltip } = await editor(t, 'light')
  await start()
  await update(restarting)
  await t.waitFor(async () => assert.ok(await moving(active)))
  await button('Stop').click()
  await button('Run').waitFor()
  assert.equal(await markers.count(), 0)

  await start()
  await update(restarting)
  await t.waitFor(async () => assert.ok(await moving(active)))
  const failure = {
    ...anticipated, state: 'failed', reason: 'The replacement runtime could not be started or verified. Resume to try again.',
  }
  await update(failure)
  const failed = icon('Runtime failed for Test preview')
  await failed.waitFor()
  assert.equal(await markers.count(), 1)
  assert.equal(await moving(failed), false)
  await failed.hover()
  await checkTooltip(failed, failure.reason)
  await page.evaluate(() => window.finishRun())
})
