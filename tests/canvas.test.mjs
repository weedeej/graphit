// After npm run build, run node tests/canvas.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

test('fitting a wide graph keeps node instructions visible below the title', async t => {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const nodes = [
    { id: 'draft', title: 'Draft', instruction: 'Write the release notes.', x: 0, y: 0 },
    { id: 'review', title: 'Check the release notes', instruction: 'Verify the links and check the spelling.', x: 2070, y: 0 },
  ]
  await installCanvas(page, { title: 'Notes', nodes, edges: [{ source: 'draft', target: 'review' }] })
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  const actualSize = page.getByTitle('Actual size')
  await t.waitFor(async () => assert.ok(parseInt(await actualSize.innerText(), 10) < 100))
  for (const { title, instruction } of nodes) {
    const card = page.getByRole('button', { name: title, exact: true })
    const heading = await card.getByRole('heading', { name: title }).boundingBox()
    const text = card.getByText(instruction, { exact: true })
    assert.ok(await text.isVisible(), title + ' instructions should be visible at fit zoom')
    const preview = await text.boundingBox()
    const box = await card.boundingBox()
    assert.ok(preview.y >= heading.y + heading.height && preview.y + preview.height <= box.y + box.height)
  }
})

test('undo and redo keep a matched model and its downstream results after a canvas rename', async t => {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await installCanvas(page, {
    title: 'Notes',
    nodes: [
      { id: 'draft', title: 'Draft', instruction: 'Write notes', x: 0, y: 0 },
      { id: 'review', title: 'Review', instruction: 'Check notes', x: 414, y: 0 },
    ],
    edges: [{ source: 'draft', target: 'review' }],
  }, [[
    { nodeId: 'draft', status: 'completed', output: 'Notes written' },
    { nodeId: 'review', status: 'completed', output: 'Notes checked' },
  ]])
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  await page.evaluate(() => localStorage.setItem('graphit.taskPreferences.project', JSON.stringify([
    { text: 'draft', settings: { model: 'advanced' } },
  ])))
  const button = name => page.getByRole('button', { name, exact: true })
  const complete = page.getByRole('button', { name: /2 \/ 2/ })
  const title = page.getByLabel('Canvas title')
  await title.fill('Release notes')
  await button('Run').click()
  await complete.waitFor()
  await page.evaluate(() => localStorage.removeItem('graphit.taskPreferences.project'))
  for (const [action, expected] of [['Undo', 'Notes'], ['Redo', 'Release notes']]) {
    await button(action).click()
    assert.equal(await title.inputValue(), expected)
    assert.equal(await complete.isVisible(), true)
    assert.deepEqual(await page.evaluate(() => window.saved.nodes[0].modelSettings), { model: 'advanced' })
  }
})

test('canvas drag selects nodes and holding Space pans without changing selection', async (t) => {
  const browser = process.env.CDP_URL
    ? await chromium.connectOverCDP(process.env.CDP_URL)
    : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const nodes = ['First', 'Second', 'Third'].map((title, i) => ({
    id: title, title, instruction: '', x: i * 400, y: 0,
  }))
  await installCanvas(page, { title: 'Test', nodes, edges: [] })
  await page.goto(new URL('../dist/index.html', import.meta.url).href)

  const node = (name) => page.getByRole('button', { name, exact: true })
  const titles = page.getByRole('article').getByRole('heading')
  async function drag(x, y, toX, toY) {
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(toX, toY, { steps: 5 })
    await page.mouse.up()
  }

  const first = await node('First').boundingBox()
  const second = await node('Second').boundingBox()
  const x = first.x - 20
  const y = first.y - 20
  await drag(x, y, second.x + second.width + 20, second.y + second.height + 20)
  assert.deepEqual(await node('First').boundingBox(), first)

  await page.keyboard.down('Space')
  await drag(x, y, x + 40, y + 30)
  await page.keyboard.up('Space')
  const moved = { ...first, x: first.x + 40, y: first.y + 30 }
  assert.deepEqual(await node('First').boundingBox(), moved)
  await page.keyboard.press('Delete')
  assert.deepEqual(await titles.allTextContents(), ['Third'])

  await page.getByRole('button', { name: 'Undo' }).click()
  await drag(moved.x - 20, moved.y - 20, moved.x + moved.width + 20, moved.y + moved.height + 20)
  await page.keyboard.press('Delete')
  assert.deepEqual(await titles.allTextContents(), ['Second', 'Third'])

  await node('Second').click()
  const instructions = page.getByLabel('Instructions')
  await instructions.pressSequentially('one two')
  assert.equal(await instructions.inputValue(), 'one two')
})
