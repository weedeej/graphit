// After npm run build, run node tests/canvas.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'

test('canvas drag selects nodes and holding Space pans without changing selection', async (t) => {
  const browser = process.env.CDP_URL
    ? await chromium.connectOverCDP(process.env.CDP_URL)
    : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.addInitScript(() => {
    const nodes = ['First', 'Second', 'Third'].map((title, i) => ({
      id: title, title, instruction: '', x: i * 400, y: 0,
    }))
    window.graphit = {
      load: async () => ({ workspace: '', graph: { title: 'Test', nodes, edges: [] } }),
      save: async () => {},
      onProgress: () => () => {},
    }
  })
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
