// After npm run build, run node tests/result-preview.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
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

const booking = {
  'src/booking.html': `<!doctype html>
    <link rel="stylesheet" href="./booking.css?v=1">
    <form><img src="/summit.svg" alt="Summit">
      <h1>Summit trail</h1>
      <label>Hikers <input type="number" min="1" value="1"></label>
      <button disabled>Reserve</button> <output></output>
    </form>
    <script type="module" src="booking.js"></script>`,
  'src/booking.css': `@import "./palette.css";
    body { background: #eaf1ed; font: 18px system-ui }
    form { margin: 5vh auto; width: min(400px, 80%); padding: 24px; background: white }
    img { width: 100% }
    input, button { padding: 8px 14px; font: inherit }
    input { width: 4em }
    button { border: none; background: var(--forest); color: white }
    output { display: block; margin-top: 16px }`,
  'src/palette.css': ':root { --forest: #14604c; color: var(--forest) }',
  'summit.svg': `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="120">
    <rect width="400" height="120" fill="#d2e7e9"/><circle cx="280" cy="48" r="28" fill="#ffb870"/>
    <path fill="#458c7a" d="M0 120L128 12L280 120Z"/><path fill="#14604c" d="M120 120L230 50L400 120Z"/></svg>`,
  'src/price.js': 'export const price = 12',
  'src/booking.js': `import { price } from './price.js'
    document.querySelector('button').disabled = false
    document.querySelector('form').onsubmit = event => {
      event.preventDefault()
      document.querySelector('output').value = 'Total $' + document.querySelector('input').value * price
    }`,
}

async function reserve(doc) {
  const submit = doc.getByRole('button', { name: 'Reserve', disabled: false })
  await submit.waitFor()
  const hikers = doc.getByLabel('Hikers')
  await hikers.fill('2')
  await hikers.press('Tab')
  assert.ok(await submit.evaluate(button => button.matches(':focus-visible')))
  await submit.click()
  const first = await doc.getByRole('status').innerText()
  await hikers.fill('3')
  await hikers.press('Enter')
  const second = await doc.getByRole('status').innerText()
  const color = await submit.evaluate(button => getComputedStyle(button).backgroundColor)
  const width = await doc.getByAltText('Summit').evaluate(async image => {
    await image.decode()
    return image.naturalWidth
  })
  return { first, second, color, width }
}

test('node and Quick Chat run the same project page as Chromium without exposing the desktop or private files', async t => {
  const output = '[Book a hike](src/booking.html)'
  const { page, inspector, folder } = await openResultProject(t, { output, reply: output })
  for (const [file, body] of Object.entries(booking)) writeFileSync(join(folder, file), body)
  const outside = join(folder, '..', 'private.svg')
  writeFileSync(outside, booking['summit.svg'])
  writeFileSync(join(folder, '.env'), 'TEST_TOKEN=fixture')
  await page.evaluate(() => localStorage.setItem('preview-test', 'desktop'))

  // Give an ordinary browser the very same files without starting a network server.
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const reference = await browser.newPage()
  await reference.route('https://hikes.test/**', route => {
    const file = new URL(route.request().url()).pathname.slice(1)
    return Object.hasOwn(booking, file) ? route.fulfill({ path: join(folder, file) }) : route.abort()
  })
  await reference.goto('https://hikes.test/src/booking.html')
  const expected = await reserve(reference)
  assert.deepEqual(expected, { first: 'Total $24', second: 'Total $36', color: 'rgb(20, 96, 76)', width: 400 })

  async function compare(panel) {
    await button(result(panel), 'Preview UI').click()
    const doc = surface(preview(page)).getByTitle('Preview document').contentFrame()
    assert.deepEqual(await reserve(doc), expected)
    const access = await doc.locator('body').evaluate(async (_, url) => {
      let host = false
      try { host = !!parent.document } catch {}
      const storage = localStorage.getItem('preview-test')
      localStorage.setItem('preview-test', 'preview')
      const credentials = await fetch('/.env').then(response => response.ok, () => false)
      const image = new Image()
      image.src = url
      const outside = await image.decode().then(() => true, () => false)
      return { host, storage, credentials, outside, bridge: !!window.graphit, node: !!window.require || !!window.process }
    }, pathToFileURL(outside).href)
    assert.deepEqual(access, { host: false, storage: null, credentials: false, outside: false, bridge: false, node: false })
    assert.equal(await page.evaluate(() => localStorage.getItem('preview-test')), 'desktop')
    await button(preview(page), 'Close preview').click()
  }

  await button(page, 'Inspect pages').click()
  await compare(inspector)
  const name = 'Quick Chat for Website'
  if (!await button(page, name).isVisible()) await button(page, 'Show sidebar').click()
  await button(page, name).click()
  const chat = page.getByRole('region', { name })
  await field(chat, 'Message').fill('Show the booking page.')
  await field(chat, 'Message').press('Enter')
  // The automatic thumbnail loads visual assets, but only Preview UI runs the module that enables Reserve.
  const thumbnail = result(chat).getByTitle('Preview document')
  await thumbnail.waitFor()
  const still = thumbnail.contentFrame()
  const submit = still.getByText('Reserve', { exact: true })
  assert.ok(await submit.evaluate(button => button.disabled))
  assert.equal(await submit.evaluate(button => getComputedStyle(button).backgroundColor), expected.color)
  assert.equal(await still.getByAltText('Summit').evaluate(image => image.naturalWidth), expected.width)
  await compare(chat)
})

test('node feedback tracks a live HTML element through zoom, scroll, resize and reload, then flags changed content', async t => {
  const output = '**Checkout** is ready. [Inspect the page](src/checkout.html)'
  const { page, app, inspector, folder, saved } = await openResultProject(t, { output })
  const path = join(folder, 'src', 'checkout.html')
  const html = `<!doctype html><style>
    body { height: 1800px }
    #purchase { position: absolute; left: 32%; top: 280px; width: 120px; height: 48px }
    @media (prefers-reduced-motion: reduce) { #purchase { margin-left: 100px } }
    </style><button id="purchase" onclick="this.textContent='Clicked'">Buy now</button>
    <script>document.getElementById('purchase').textContent += '!'</script>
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
  const target = async () => {
    const rect = await purchase.evaluate(button => button.getBoundingClientRect().toJSON())
    const box = await frame.boundingBox()
    const scale = box.width / await frame.evaluate(frame => frame.clientWidth)
    return { x: box.x + rect.x * scale, y: box.y + rect.y * scale, width: rect.width * scale, height: rect.height * scale }
  }
  async function clickPurchase() {
    const box = await target()
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  }
  async function pickButton() {
    await button(dialog, 'Select element').click()
    await clickPurchase()
    await checkSelection(t, dialog, 'Selected element', target)
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await button(panel, 'Preview UI').click()
  await purchase.waitFor()
  const originalX = await purchase.evaluate(button => button.getBoundingClientRect().x)
  const offset = await purchase.evaluate(() => {
    window.scrollBy(0, 64)
    return window.scrollY
  })
  assert.ok(offset > 0)
  const initial = await frame.boundingBox()
  await button(dialog, 'Zoom in').click()
  await t.waitFor(async () => assert.ok((await frame.boundingBox()).width > initial.width))
  await surface(dialog).evaluate(view => { view.scrollTop = 160 })
  assert.ok(await surface(dialog).evaluate(view => view.scrollTop > 0))
  await pickButton()
  assert.equal(await purchase.textContent(), 'Buy now!')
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
  assert.equal(await purchase.evaluate(() => window.scrollY), offset)
  assert.ok(await purchase.evaluate(button => button.getBoundingClientRect().x) > originalX)
  const beforeResize = await frame.boundingBox()
  const win = await app.browserWindow(page)
  await win.evaluate(window => window.setContentSize(800, 600))
  await t.waitFor(async () => assert.ok((await frame.boundingBox()).width < beforeResize.width))
  await checkSelection(t, dialog, 'Selected element', target)
  await pickButton()
  await button(dialog, 'Cancel').click()
  await clickPurchase()
  assert.equal(await purchase.textContent(), 'Clicked')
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
  const html = `<h1>Basket</h1><button onclick="this.textContent='Added'">Add item</button>`
  const reply = ['```html', html, '```'].join('\n')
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
  await button(frame.contentFrame(), 'Add item').click()
  await button(frame.contentFrame(), 'Added').waitFor()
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
  await button(frame.contentFrame(), 'Add item').waitFor()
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
