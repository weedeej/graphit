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

test('adding robots to existing timed activity preserves both cards at actual size', async t => {
  const nodes = [
    { id: 'review', title: 'Review checkout', instruction: 'Check checkout.', x: 0, y: 0 },
    { id: 'build', title: 'Build landing page', instruction: 'Build.', x: 0, y: 190 },
  ]
  const now = Date.now()
  const entries = [
    ...workers('review', ['Cart', 'Tax']),
    ...workers('build', ['Navigation', 'Product photos', 'Signup form']),
  ].map(item => ({ ...item, startedAt: now - 65_000, endedAt: now - 4_000 }))
  const { page, button } = await openCanvas(t, {
    graph: { title: 'Storefront', nodes, edges: [] },
    run: { mode: 'run', status: 'running', dispatchId: 'run' },
    progress: nodes.map(({ id }) => ({ nodeId: id, status: 'running' })),
    activity: entries.map(({ subagent, ...entry }) => entry),
  })
  await page.getByTitle('Actual size').click()
  const cards = () => Promise.all(nodes.map(node => button(node.title).boundingBox()))
  const before = await cards()
  await page.evaluate(items => items.forEach(window.activity), entries)
  for (const { id, title } of nodes) {
    const row = page.getByRole('group', { name: title + ' subagents' })
    await row.waitFor()
    await checkPosition(button(title), row, id === 'review')
  }
  assert.deepEqual(await cards(), before)
})

test('both card logs follow bursts through row placement and completion until the reader scrolls away', async t => {
  const { page, log, button } = await openCanvas(t, {
    graph, run: { mode: 'run', status: 'running', dispatchId: 'run' },
    progress: graph.nodes.map(({ id }) => ({ nodeId: id, status: id === 'design' ? 'completed' : 'running' })),
    activity: [],
  })
  const now = Date.now()
  const bursts = records.map(worker => {
    const { nodeId, id, subagent } = worker
    return [worker, ...['Search files', 'Read ' + subagent.name + '.tsx', 'Run npm test'].map(text => ({
      nodeId, id: id + ':' + text, kind: 'tool', status: 'completed', text: 'Subagent ' + subagent.name + ' · ' + text,
      startedAt: now - 2000, endedAt: now, subagent: { ...subagent, lifecycle: false },
    }))]
  })
  const entry = (nodeId, text) => ({ nodeId, id: 'run:' + nodeId + ':' + text, kind: 'tool', status: 'completed',
    text, startedAt: now - 9000, endedAt: now })
  await page.evaluate(async batches => {
    for (const items of batches) {
      items.forEach(window.activity)
      await new Promise(requestAnimationFrame)
    }
    window.progress({ nodeId: 'review', status: 'completed', output: 'All checkout checks passed.' })
  }, [...bursts, [entry('review', 'Run checkout tests'), entry('build', 'Assemble page sections')]])
  await button('Review checkout').getByText('All checkout checks passed.').waitFor()
  await page.getByTitle('Actual size').click()
  const review = log('Review checkout')
  const build = log('Build landing page')
  const visible = async (feed, label) => {
    const viewport = await feed.boundingBox()
    const line = await feed.getByText(label, { exact: true }).boundingBox()
    assert.ok(line.y >= viewport.y && bottom(line) <= bottom(viewport), label + ' is fully visible')
  }
  await t.waitFor(() => visible(review, 'Run checkout tests'))
  await t.waitFor(() => visible(build, 'Assemble page sections'))
  const paused = await build.evaluate(el => { el.scrollTop /= 2; return el.scrollTop })
  assert.ok(paused > 0)
  const append = text => page.evaluate(item => window.activity(item), entry('build', text))
  await append('Review layout')
  await build.getByText('Review layout').waitFor()
  assert.equal(await build.evaluate(el => el.scrollTop), paused)
  await build.evaluate(el => { el.scrollTop = el.scrollHeight })
  await append('Check links')
  await t.waitFor(() => visible(build, 'Check links'))
})

test('streaming replacements on ten cards keep a paused reader and follow the other workers', async t => {
  const nodes = Array.from({ length: 10 }, (_, i) => ({
    id: 'task' + i, title: 'Task ' + i, instruction: 'Review the changes.', x: 0, y: i * 256,
  }))
  const workers = nodes.flatMap(({ id }) => Array.from({ length: 10 }, (_, i) =>
    lifecycle(id, id + '-attempt', String(i), 'Reader ' + i, 'running', true)))
  const notes = workers.map(({ nodeId, attemptId, id, subagent }) => ({
    nodeId, attemptId, id: id + ':comment', kind: 'commentary', subagent: { ...subagent, lifecycle: false },
    text: 'Subagent ' + subagent.name + ' · Checking changes.',
  }))
  const { page, log, button } = await openCanvas(t, {
    graph: { title: 'Review', nodes, edges: [] },
    run: { mode: 'run', status: 'running', dispatchId: 'run' },
    progress: nodes.map(({ id }) => ({ nodeId: id, status: 'running' })),
    activity: [...workers, ...notes],
  })
  const reader = log('Task 4')
  const following = log('Task 5')
  const paused = await reader.evaluate(el => { el.scrollTop /= 2; return el.scrollTop })
  assert.ok(paused > 0)
  const more = button('Show all Task 5 subagents')
  await more.click()
  const list = page.getByRole('list', { name: 'Subagents' })
  await list.getByRole('button', { name: 'Reader 9, In progress' }).click()
  const inspector = page.getByRole('log', { name: 'Reader 9 activity' })
  await inspector.getByText('Checking changes.').waitFor()
  await page.evaluate(entries => entries.forEach(window.activity), notes.map(item => ({
    ...item, text: item.text + ' Finished reviewing the changes in ' + item.nodeId + '.',
  })))
  await inspector.getByText(/Finished reviewing the changes in task5/).waitFor()
  await following.getByText(/Reader 9 .*Finished reviewing the changes in task5/).waitFor()
  await reader.getByText(/Reader 9 .*Finished reviewing the changes in task4/).waitFor()
  assert.equal(await reader.evaluate(el => el.scrollTop), paused)
  assert.ok(await following.evaluate(el => el.scrollTop + el.clientHeight === el.scrollHeight))
  assert.equal(await following.getByText(/Finished reviewing/).count(), 10)
  assert.equal(await inspector.getByText(/Finished reviewing/).count(), 1)
})

test('a streaming worker can grow, shrink and regrow its card without moving its neighbor', async t => {
  const nodes = [
    { id: 'review', title: 'Review', instruction: 'Check the draft.', x: 0, y: 0 },
    { id: 'publish', title: 'Publish', instruction: 'Publish the result.', x: 0, y: 256 },
  ]
  const worker = lifecycle('review', 'draft', 'reader', 'Reader', 'running', true)
  const { page, button, log } = await openCanvas(t, {
    graph: { title: 'Release', nodes, edges: [] },
    run: { mode: 'run', status: 'running', dispatchId: 'run' },
    progress: [{ nodeId: 'review', status: 'running' }], activity: [worker],
  })
  await page.getByTitle('Actual size').click()
  const row = page.getByRole('group', { name: 'Review subagents' })
  const review = button('Review')
  await t.waitFor(() => checkPosition(review, row, false))
  const short = await review.boundingBox()
  const neighbor = await button('Publish').boundingBox()
  const replace = text => page.evaluate(item => window.activity(item), {
    nodeId: worker.nodeId, attemptId: worker.attemptId, id: worker.id + ':comment', kind: 'commentary',
    subagent: { ...worker.subagent, lifecycle: false }, text,
  })
  for (const topic of ['Layout', 'Typography']) {
    await replace('Subagent Reader · ' + (topic + ' checks are in progress. ').repeat(20))
    await t.waitFor(() => checkPosition(review, row, true))
    const tall = await review.boundingBox()
    assert.ok(tall.height > short.height)
    await replace('Subagent Reader · ' + topic + ' checks passed.')
    await log('Review').getByText(new RegExp(topic + ' checks passed')).waitFor()
    await t.waitFor(async () => assert.ok((await review.boundingBox()).height < tall.height))
    await replace('')
    await t.waitFor(() => checkPosition(review, row, false))
    assert.deepEqual(await review.boundingBox(), short)
    assert.deepEqual(await button('Publish').boundingBox(), neighbor)
  }
})

for (const pan of [false, true]) {
  const expected = pan ? 'preserves a deliberate pan' : 'clears the toolbar at Actual size'
  test('a growing subagent row ' + expected, async t => {
    const { page, button } = await openCanvas(t, {
      graph, run: { mode: 'run', status: 'running', dispatchId: 'run' },
      progress: graph.nodes.map(({ id }) => ({ nodeId: id, status: id === 'design' ? 'completed' : 'running' })),
      activity: [],
    })
    await page.setViewportSize({ width: 1740, height: 881 })
    await button('Fit graph').click()
    const size = page.getByTitle('Actual size')
    await size.click()
    const build = button('Build landing page')
    const row = page.getByRole('group', { name: 'Build landing page subagents' })
    const entries = records.filter(item => item.nodeId === 'build')
    await page.evaluate(item => window.activity(item), entries[0])
    await row.waitFor()
    const first = await build.boundingBox()
    if (pan) {
      await page.keyboard.down('Space')
      await page.mouse.move(first.x - 30, first.y)
      await page.mouse.down()
      await page.mouse.move(first.x - 30, first.y + 20, { steps: 5 })
      await page.mouse.up()
      await page.keyboard.up('Space')
    }
    const before = await build.boundingBox()
    if (pan) assert.ok(before.y > first.y)
    await page.evaluate(items => items.forEach(window.activity), entries.slice(1))
    await row.getByRole('button', { name: /Show all/ }).waitFor()
    await t.waitFor(async () => {
      const card = await build.boundingBox()
      assert.ok(card.height > before.height)
      assert.equal(card.x, before.x)
      assert.equal(await size.innerText(), '100%')
      if (pan) assert.equal(card.y, before.y)
      else {
        const badge = row.getByLabel('Completed').first()
        assert.ok(bottom(await badge.boundingBox()) < (await button('Undo').boundingBox()).y)
        await row.getByRole('button').first().click({ trial: true })
      }
    })
  })
}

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
