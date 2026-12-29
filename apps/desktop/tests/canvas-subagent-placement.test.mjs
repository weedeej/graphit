// Run node tests/canvas-subagent-placement.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { lifecycle, openCanvas } from './subagent-canvas.mjs'

const graph = {
  title: 'Storefront',
  nodes: [
    { id: 'design', title: 'Read brief', instruction: 'Check design files.', x: 0, y: 88 },
    { id: 'review', title: 'Review checkout', instruction: 'Check the cart.', x: 414, y: 0 },
    { id: 'build', title: 'Build landing page', instruction: 'Assemble page sections.', x: 414, y: 176 },
  ],
  edges: [{ source: 'design', target: 'review' }, { source: 'design', target: 'build' }],
}
const workers = (id, names) => names.map(name => lifecycle(id, id + '-attempt', name, name, 'completed'))
const records = [
  ...workers('review', ['Cart', 'Tax', 'Payment', 'Shipping', 'Billing', 'Offers', 'Receipt']),
  ...workers('build', ['Navigation', 'Product photos', 'Signup form', 'Hero layout', 'Pricing', 'Footer']),
]

async function storefront(t, { live = false, layout = graph } = {}) {
  const status = live ? 'running' : 'completed'
  const { page, button, log } = await openCanvas(t, {
    graph: layout, run: { mode: 'run', status, dispatchId: 'run' },
    progress: layout.nodes.map(({ id }) => ({ nodeId: id, status: id === 'design' ? 'completed' : status })),
    // Start with the same log text so the comparison isolates the space used by the rows.
    activity: live ? records.map(({ subagent, ...entry }) => entry) : records,
  })
  const row = title => page.getByRole('group', { name: title + ' subagents' })
  return { page, button, log, review: row('Review checkout'), build: row('Build landing page') }
}

const bottom = box => box.y + box.height

async function checkPosition(parent, row, inside) {
  const card = await parent.boundingBox()
  const strip = await row.boundingBox()
  if (inside) assert.ok(strip.y >= card.y && bottom(strip) <= bottom(card), 'Crowded row stays inside its card')
  else assert.equal(Math.round(strip.y), Math.round(bottom(card)), 'Branches start at the parent')
  const buttons = await row.getByRole('button').all()
  assert.ok(buttons.length > 0)
  let left = card.x
  for (const button of buttons) {
    const box = await button.boundingBox()
    assert.ok(box.x >= left && box.x + box.width <= card.x + card.width, 'Buttons fit side by side')
    assert.ok(box.y >= strip.y && bottom(box) <= bottom(strip), 'Buttons fit in their row')
    left = box.x + box.width
  }
}

test('live rows avoid the next card without changing card bounds, ports or connections', async t => {
  const layout = structuredClone(graph)
  layout.nodes.find(node => node.id === 'build').y = 156
  const { page, button, log, review, build } = await storefront(t, { live: true, layout })
  const cards = () => Promise.all(layout.nodes.flatMap(({ title }) => [
    button(title), button(title).getByTitle('Input'), button(title).getByTitle('Drag to connect'),
  ]).map(item => item.boundingBox()))
  const wires = () => Promise.all(layout.edges.map(({ source, target }) =>
    page.getByLabel('Edge from ' + source + ' to ' + target).boundingBox()))
  await log('Review checkout').waitFor()
  const before = await cards()
  const connections = await wires()
  await page.evaluate(entries => entries.forEach(window.activity), records)
  await build.waitFor()
  await checkPosition(button('Review checkout'), review, true)
  await checkPosition(button('Build landing page'), build, false)
  assert.deepEqual(await cards(), before)
  assert.deepEqual(await wires(), connections)
  const activity = await log('Review checkout').boundingBox()
  assert.ok(activity.height > 0 && bottom(activity) <= (await review.boundingBox()).y)

  await page.evaluate(() => window.progress({
    nodeId: 'review', status: 'completed', output: 'Checkout verified.\nAll tests passed.',
  }))
  const card = button('Review checkout')
  await card.getByText('Checkout verified.', { exact: false }).waitFor()
  const feed = await log('Review checkout').boundingBox()
  const entry = await log('Review checkout').getByText(/Subagent Receipt/).boundingBox()
  const result = await card.locator('.node-result-preview').boundingBox()
  assert.ok(feed.height >= entry.height && bottom(feed) <= result.y, 'The result leaves a full activity entry visible')
  assert.ok(result.height > 0 && bottom(result) <= (await review.boundingBox()).y, 'The row clears the result')
  // The incoming wire stops animating at completion. Card and port geometry stays the same.
  assert.deepEqual(await cards(), before)
})

test('a crossing wire stays clear of the row and can still be selected and disconnected', async t => {
  const crossing = {
    title: 'Parallel tasks',
    nodes: [
      { id: 'review', title: 'Review', instruction: 'Check pages.', x: 0, y: 0 },
      { id: 'left', title: 'Draft', instruction: 'Write notes.', x: -414, y: 128 },
      { id: 'right', title: 'Publish', instruction: 'Post notes.', x: 414, y: 128 },
    ],
    edges: [{ source: 'left', target: 'right' }],
  }
  const { page, button } = await openCanvas(t, {
    graph: crossing, run: { mode: 'run', status: 'completed', dispatchId: 'run' },
    progress: [{ nodeId: 'review', status: 'completed' }], activity: workers('review', ['Cart']),
  })
  const row = page.getByRole('group', { name: 'Review subagents' })
  const edge = page.getByLabel('Edge from left to right')
  const remove = button('Remove connection')
  await row.waitFor()
  assert.ok(bottom(await row.boundingBox()) <= (await edge.boundingBox()).y)
  await edge.click()
  assert.ok(bottom(await row.boundingBox()) <= (await remove.boundingBox()).y)
  await remove.click()
  await edge.waitFor({ state: 'hidden' })
  assert.deepEqual(await page.evaluate(() => window.saved), { ...crossing, edges: [] })
})

test('zoom, dragging a neighbor and undo keep both rows attached and preserve dependencies', async t => {
  const { page, button, review, build } = await storefront(t)
  const upper = button('Review checkout')
  const lower = button('Build landing page')
  await review.waitFor()
  const original = await upper.boundingBox()
  await button('Zoom out').click()
  await t.waitFor(async () => assert.ok((await upper.boundingBox()).width < original.width))
  await checkPosition(upper, review, true)
  await checkPosition(lower, build, false)

  const start = await lower.getByRole('heading').boundingBox()
  const offset = (await lower.boundingBox()).height
  const row = await build.boundingBox()
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2)
  await page.mouse.down()
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2 + offset, { steps: 5 })
  await t.waitFor(async () => {
    await checkPosition(upper, review, false)
    await checkPosition(lower, build, false)
    assert.ok((await build.boundingBox()).y > row.y, 'The lower row follows the drag before release')
  })
  await page.mouse.up()
  await checkPosition(lower, build, false)
  const saved = await page.evaluate(() => window.saved)
  const moved = saved.nodes.find(node => node.id === 'build')
  assert.ok(moved.y > graph.nodes[2].y)
  assert.deepEqual(saved, { ...graph, nodes: graph.nodes.map(node => node.id === 'build' ? { ...node, y: moved.y } : node) })
  await button('Undo').click()
  await t.waitFor(() => checkPosition(upper, review, true))
  assert.deepEqual(await page.evaluate(() => window.saved), graph)
  await page.getByTitle('Actual size').click()
  await t.waitFor(async () => {
    const restored = await upper.boundingBox()
    assert.equal(restored.width, original.width)
    assert.equal(restored.height, original.height)
    await checkPosition(upper, review, true)
  })
})

test('gaps, robots and overflow never select or drag the parent in either placement', async t => {
  const { page, button, review, build } = await storefront(t)
  const inspector = page.getByRole('complementary', { name: 'Node' })
  for (const row of [review, build]) {
    const controls = row.getByRole('button')
    const first = await controls.first().boundingBox()
    const second = await controls.nth(1).boundingBox()
    const x = (first.x + first.width + second.x) / 2
    const y = first.y + first.height / 2
    await page.mouse.click(x, y)
    await page.mouse.down()
    await page.mouse.move(x, y + first.height, { steps: 5 })
    await page.mouse.up()
    assert.equal(await inspector.isVisible(), false)
    await controls.first().click()
    assert.equal(await controls.first().getAttribute('aria-pressed'), 'true')
    assert.equal(await inspector.isVisible(), false)
    const more = row.getByRole('button', { name: /Show all/ })
    await more.click()
    assert.equal(await more.getAttribute('aria-expanded'), 'true')
    assert.equal(await inspector.isVisible(), false)
    assert.ok(await button('Undo').isDisabled())
  }
  await button('Review checkout').getByRole('heading').click()
  await inspector.waitFor()
})
