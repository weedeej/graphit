// After npm run build, run node tests/result-preview.test.mjs from the project root.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { annotate, button, field, openResultProject, result } from './result-project.mjs'

const preview = page => page.getByRole('dialog', { name: 'Result preview' })
const surface = dialog => dialog.getByRole('region', { name: 'UI preview' })

async function saveFeedback(dialog, note) {
  await field(dialog, 'Feedback').fill(note)
  await button(dialog, 'Save feedback').click()
  await button(dialog, 'Show feedback').filter({ hasText: note }).waitFor()
}

// Compare rendered screen coordinates, allowing for mouse and layout rounding.
async function checkSelection(t, dialog, name, expected) {
  const selection = surface(dialog).getByRole('img', { name })
  await selection.waitFor()
  await t.waitFor(async () => {
    const box = await selection.boundingBox()
    const target = await expected()
    for (const key of ['x', 'y', 'width', 'height']) {
      assert.ok(Math.abs(box[key] - target[key]) <= 1, `${key}: got ${box[key]}, expected ${target[key]}`)
    }
  })
}

async function markRegion(page, dialog, content) {
  await button(dialog, 'Mark region').click()
  const bounds = async () => {
    const { x, y, width, height } = await content.boundingBox()
    return { x: x + width / 5, y: y + height / 8, width: width / 4, height: height / 6 }
  }
  // Drag backwards so both the origin and size must be normalized.
  const { x, y, width, height } = await bounds()
  await page.mouse.move(x + width, y + height)
  await page.mouse.down()
  await page.mouse.move(x, y)
  await page.mouse.up()
  return bounds
}

test('node feedback tracks an inert HTML element through zoom, scroll, resize and reload, then flags changed content', async t => {
  const output = '**Checkout** is ready. [Inspect the page](src/checkout.html)'
  const { page, app, inspector, folder, saved } = await openResultProject(t, { output })
  const path = join(folder, 'src', 'checkout.html')
  const html = `<!doctype html><style>
    body { height: 1800px }
    #purchase { position: absolute; left: 32%; top: 280px; width: 120px; height: 48px }
    @media (prefers-reduced-motion: reduce) { #purchase { margin-left: 100px } }
    </style><button id="purchase" onclick="this.textContent='Clicked'">Buy now</button>
    <script>document.getElementById('purchase').textContent='Executed'</script>
    <img src="https://preview.invalid/tracker.png">`
  writeFileSync(path, html)
  const requests = []
  await page.route('https://preview.invalid/**', route => {
    requests.push(route.request().url())
    return route.abort()
  })
  await button(page, 'Inspect pages').click()
  const panel = result(inspector)
  const dialog = preview(page)
  const frame = surface(dialog).getByTitle('Preview document')
  const purchase = frame.contentFrame().locator('#purchase')
  // Measure the actual button in its document and map it through the displayed iframe.
  const target = () => frame.evaluate(frame => {
    const rect = frame.contentDocument.getElementById('purchase').getBoundingClientRect()
    const box = frame.getBoundingClientRect()
    const scale = box.width / frame.clientWidth
    return { x: box.x + rect.x * scale, y: box.y + rect.y * scale, width: rect.width * scale, height: rect.height * scale }
  })
  async function pickButton() {
    await button(dialog, 'Select element').click()
    const box = await target()
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await checkSelection(t, dialog, 'Selected element', target)
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await button(panel, 'Preview UI').click()
  await purchase.waitFor()
  const originalX = await purchase.evaluate(button => button.getBoundingClientRect().x)
  const initial = await frame.boundingBox()
  await button(dialog, 'Zoom in').click()
  await t.waitFor(async () => assert.ok((await frame.boundingBox()).width > initial.width))
  await surface(dialog).evaluate(view => { view.scrollTop = 160 })
  assert.ok(await surface(dialog).evaluate(view => view.scrollTop > 0))
  await pickButton()
  assert.equal(await purchase.textContent(), 'Buy now')
  assert.deepEqual(requests, [])
  const note = 'Move this button below the total.'
  await saveFeedback(dialog, note)
  await button(dialog, 'Close preview').click()

  // Editing a passage after preview feedback must preserve both kinds of annotation.
  await annotate(panel, 'Review the heading.')
  await button(panel, 'Edit annotation').click()
  const passage = 'Shorten this heading.'
  await field(panel, 'Annotation').fill(passage)
  await button(panel, 'Save annotation').click()
  await field(panel, 'Annotation').waitFor({ state: 'hidden' })
  await panel.getByText(passage).waitFor()
  const [event] = saved().progress
  assert.equal(event.output, output)
  assert.deepEqual(event.resultNotes.map(item => item.note), [note, passage])
  await page.reload()
  await button(page, 'Inspect pages').click()
  await panel.getByText(passage).waitFor()
  await button(panel, 'Show passage').click()
  await page.waitForFunction(() => getSelection().toString() === 'Checkout')
  // A media query moves the button without changing the preview source.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await button(panel, 'Preview UI').click()
  await button(dialog, 'Show feedback').filter({ hasText: note }).click()
  await checkSelection(t, dialog, 'Selected element', target)
  assert.ok(await purchase.evaluate(button => button.getBoundingClientRect().x) > originalX)
  const beforeResize = await frame.boundingBox()
  const win = await app.browserWindow(page)
  await win.evaluate(window => window.setContentSize(800, 600))
  await t.waitFor(async () => assert.ok((await frame.boundingBox()).width < beforeResize.width))
  await checkSelection(t, dialog, 'Selected element', target)
  await pickButton()
  await button(dialog, 'Cancel').click()
  await button(dialog, 'Close preview').click()

  // Same path, selector, geometry and file length. Only the contents changed.
  writeFileSync(path, html.replace('Buy now', 'Pay now'))
  await button(panel, 'Preview UI').click()
  await purchase.filter({ hasText: 'Pay now' }).waitFor()
  await dialog.getByRole('status').filter({ hasText: 'Stale feedback' }).waitFor()
  await dialog.getByText(note, { exact: true }).waitFor()
  assert.equal(await button(dialog, 'Show feedback').count(), 0)
  assert.equal(await surface(dialog).getByRole('img', { name: 'Selected element' }).count(), 0)
})

test('a screenshot region stays on the same pixels after zoom and reopening', async t => {
  const { page, inspector, folder } = await openResultProject(t, { output: '[Screenshot](receipt.png)' })
  await page.screenshot({ path: join(folder, 'receipt.png'), clip: { x: 0, y: 0, width: 600, height: 300 } })
  await button(page, 'Inspect pages').click()
  const panel = result(inspector)
  const dialog = preview(page)
  await button(panel, 'Preview UI').click()
  const image = surface(dialog).getByAltText('Preview image')
  await image.waitFor()
  assert.equal(await button(dialog, 'Select element').count(), 0)
  const initial = await image.boundingBox()
  await button(dialog, 'Zoom in').click()
  await t.waitFor(async () => assert.ok((await image.boundingBox()).width > initial.width))
  const bounds = await markRegion(page, dialog, image)
  await checkSelection(t, dialog, 'Selected region', bounds)
  const zoomed = await image.boundingBox()
  await button(dialog, 'Zoom out').click()
  await t.waitFor(async () => assert.ok((await image.boundingBox()).width < zoomed.width))
  await checkSelection(t, dialog, 'Selected region', bounds)
  await saveFeedback(dialog, 'Align this area with the receipt.')
  await button(dialog, 'Close preview').click()
  await button(panel, 'Preview UI').click()
  await button(dialog, 'Show feedback').click()
  await checkSelection(t, dialog, 'Selected region', bounds)
  await button(dialog, 'Delete feedback').click()
  await button(dialog, 'Show feedback').waitFor({ state: 'hidden' })
  assert.equal(await surface(dialog).getByRole('img', { name: 'Selected region' }).count(), 0)
})

test('Quick Chat keeps inline HTML feedback on its own turn even when the next reply is identical', async t => {
  const reply = ['```html', '<h1>Basket</h1>', '```'].join('\n')
  const { page, canvases } = await openResultProject(t, { output: 'Reviewed.', reply })
  const name = 'Quick Chat for Website'
  if (!await button(page, name).isVisible()) await button(page, 'Show sidebar').click()
  await button(page, name).click()
  const chat = page.getByRole('region', { name })
  const input = field(chat, 'Message')
  await input.fill('Preview the basket.')
  await input.press('Enter')
  const dialog = preview(page)
  const frame = surface(dialog).getByTitle('Preview document')
  await button(result(chat), 'Preview UI').click()
  await frame.contentFrame().getByText('Basket').waitFor()
  const bounds = await markRegion(page, dialog, frame)
  await checkSelection(t, dialog, 'Selected region', bounds)
  const note = 'Use a lighter background here.'
  await saveFeedback(dialog, note)
  await button(dialog, 'Close preview').click()
  await button(chat, 'Minimize chat').click()
  await button(page, 'Chat for Website').click()
  await input.fill('Show it again.')
  await input.press('Enter')
  await button(result(chat).nth(1), 'Preview UI').click()
  await frame.contentFrame().getByText('Basket').waitFor()
  assert.equal(await dialog.getByText(note).count(), 0)
  assert.equal(await surface(dialog).getByRole('img', { name: 'Selected region' }).count(), 0)
  await button(dialog, 'Close preview').click()
  await button(result(chat).first(), 'Preview UI').click()
  await button(dialog, 'Show feedback').filter({ hasText: note }).click()
  await checkSelection(t, dialog, 'Selected region', bounds)
  await button(dialog, 'Close preview').click()
  await button(chat, 'Close chat').click()
  await chat.waitFor({ state: 'hidden' })
  await button(page, name).click()
  await input.waitFor()
  assert.equal(await result(chat).count(), 0)
  assert.doesNotMatch(JSON.stringify(await canvases()), /lighter background|Basket/)
})
