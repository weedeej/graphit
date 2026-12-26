// After npm run build, run node tests/agent-additions.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

test('agent additions stay linked to their source across rerun, deletion and undo', async (t) => {
  const browser = process.env.CDP_URL
    ? await chromium.connectOverCDP(process.env.CDP_URL)
    : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const graph = {
    title: 'Invoices',
    nodes: [
      { id: 'load', title: 'Import', instruction: 'Read invoices.', x: 0, y: 0 },
      { id: 'sum', title: 'Total', instruction: 'Sum invoices.', x: 414, y: 0 },
    ],
    edges: [{ source: 'load', target: 'sum' }],
  }
  const additions = [
    { title: 'Duplicate detection', description: 'Skipped repeated invoice IDs.' },
    { title: 'Error log', description: 'Recorded invalid rows in a log.' },
  ]
  await installCanvas(page, graph, [1, 2].map(batch => [
    { nodeId: 'load', status: 'completed', output: 'Imported batch ' + batch, additions },
    { nodeId: 'sum', status: 'completed', output: 'Total calculated.', additions: [] },
  ]))
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const cards = page.getByRole('article')
  const radius = (card) => card.evaluate((el) => getComputedStyle(el).borderRadius)
  const savedGraph = async (count) => (await page.waitForFunction(
    (count) => window.saved?.nodes.length === count && window.saved, count,
  )).jsonValue()

  const count = graph.nodes.length + additions.length
  for (const batch of [1, 2]) {
    await button('Run').click()
    await button('Import').click()
    await page.getByRole('group', { name: 'Result', exact: true }).getByText('Imported batch ' + batch, { exact: true }).waitFor()
    await page.getByTitle('Actual size').click()
    await button('Import').getByText('Imported batch ' + batch, { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: /2 \/ 2/ }).isVisible(), true)
    assert.equal(await cards.count(), count)
    assert.ok(parseFloat(await radius(button('Import').getByRole('article'))) > 0)

    const saved = await savedGraph(count)
    assert.equal(saved.edges.length, graph.edges.length + additions.length)
    for (const { title, description } of additions) {
      const card = cards.filter({ has: page.getByRole('heading', { name: title, exact: true }) })
      assert.equal(await card.getByText(description, { exact: true }).isVisible(), true)
      assert.equal(await radius(card), '0px')
      const node = saved.nodes.find((step) => step.title === title)
      assert.equal(node.additionOf, 'load')
      assert.equal(node.instruction, description)
      assert.ok(saved.edges.some((edge) => edge.source === 'load' && edge.target === node.id))
      await page.getByLabel('Edge from load to ' + node.id, { exact: true }).waitFor({ state: 'attached' })
    }
  }

  const beforeDelete = await savedGraph(count)
  await button('Delete node').click()
  const remaining = await savedGraph(1)
  assert.deepEqual(remaining.nodes.map((node) => node.id), ['sum'])
  assert.deepEqual(remaining.edges, [])
  assert.deepEqual(await cards.getByRole('heading').allTextContents(), ['Total'])

  await button('Undo').click()
  assert.deepEqual(await savedGraph(count), beforeDelete)
  assert.equal(await cards.count(), count)
})
