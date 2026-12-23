// After npm run build, run node tests/clean-graph.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'

test('Clean graph separates nodes, preserves connections and undoes in one step', async (t) => {
  const browser = process.env.CDP_URL
    ? await chromium.connectOverCDP(process.env.CDP_URL)
    : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const graph = {
    title: 'Review',
    nodes: ['finish', 'docs', 'standalone', 'code', 'start'].map((id, i) => ({
      id, title: id.toUpperCase(), instruction: 'Check ' + id, x: i * 10, y: 0,
    })),
    edges: [
      { source: 'start', target: 'code' }, { source: 'start', target: 'docs' },
      { source: 'docs', target: 'finish' }, { source: 'code', target: 'finish' },
    ],
  }
  await page.addInitScript((graph) => {
    window.graphit = {
      load: async () => ({ workspace: '', graph }),
      save: async (next) => { window.saved = structuredClone(next) },
      onProgress: () => () => {},
    }
  }, graph)
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  const button = (name) => page.getByRole('button', { name, exact: true })
  async function clickAndReadGraph(name) {
    await page.evaluate(() => { window.saved = null })
    await button(name).click()
    return (await page.waitForFunction(() => window.saved)).jsonValue()
  }

  const cleaned = await clickAndReadGraph('Clean graph')
  const contents = ({ nodes, ...rest }) => ({ ...rest, nodes: nodes.map(({ x, y, ...node }) => node) })
  assert.deepEqual(contents(cleaned), contents(graph))

  const boxes = new Map()
  for (const { id, title } of graph.nodes) {
    const box = await button(title).boundingBox()
    for (const [other, b] of boxes) {
      assert.ok(box.x + box.width <= b.x || b.x + b.width <= box.x ||
        box.y + box.height <= b.y || b.y + b.height <= box.y, `${id} overlaps ${other}`)
    }
    boxes.set(id, box)
  }
  for (const { source, target } of graph.edges) {
    const from = boxes.get(source)
    assert.ok(from.x + from.width <= boxes.get(target).x, `${source} should precede ${target}`)
  }

  await button('Clean graph').click()
  assert.deepEqual(await clickAndReadGraph('Undo'), graph)
  assert.deepEqual(await clickAndReadGraph('Redo'), cleaned)
})
