// Run node --test tests/completed-output.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { lifecycle, openCanvas } from './subagent-canvas.mjs'

const lastLine = 'Receipt verified.'
const output = 'Checked totals.\n'.repeat(20) + lastLine

async function checkout(t, result = output) {
  const { page, button } = await openCanvas(t, {
    graph: {
      title: 'Storefront',
      nodes: [
        { id: 'draft', title: 'Draft', instruction: 'Prepare cart.', x: 0, y: 0 },
        { id: 'review', title: 'Review', instruction: 'Check checkout.', x: 0, y: 176 },
        { id: 'send', title: 'Send', instruction: 'Send receipt.', x: 0, y: 352 },
      ],
      edges: [{ source: 'draft', target: 'review' }, { source: 'review', target: 'send' }],
    },
    run: { mode: 'run', status: 'failed', dispatchId: 'run' },
    progress: [
      { nodeId: 'draft', status: 'completed', output: '  ' },
      { nodeId: 'review', status: 'completed', output: result, startedAt: 10_000, endedAt: 113_000 },
      { nodeId: 'send', status: 'failed', output: 'Delivery failed.' },
    ],
    activity: ['Cart', 'Tax'].map(name => lifecycle('review', 'attempt', name, name, 'completed')),
  })
  const row = page.getByRole('group', { name: 'Review subagents' })
  await row.waitFor()
  const preview = page.getByRole('region', { name: 'Completed node output' })
  return { page, button, card: button('Review'), row, preview }
}

test('the completed result follows both axes, freezes across the gap and stays scrollable and copyable', async t => {
  const { page, card, preview } = await checkout(t)
  await page.clock.install()
  const box = await card.boundingBox()
  await page.mouse.move(box.x + box.width / 3, box.y + box.height / 4)
  await preview.waitFor()
  const completed = preview.getByText('Completed', { exact: true })
  assert.equal(await completed.evaluate(el => getComputedStyle(el).color),
    await card.getByRole('article').getByTitle('Completed').evaluate(el => getComputedStyle(el).backgroundColor))
  assert.equal(await preview.getByLabel('Duration, 1m 43s').innerText(), '1m 43s')
  assert.doesNotMatch(await preview.innerText(), /Review|Check checkout|Cart|Tax/)
  const text = preview.getByText(output, { exact: true })
  assert.equal(await text.textContent(), output)

  const initial = await preview.boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + 2)
  const frozen = await preview.boundingBox()
  assert.ok(frozen.x > initial.x && frozen.y < initial.y)
  const bottom = frozen.y + frozen.height
  assert.ok(bottom < box.y)
  await page.mouse.move(frozen.x + frozen.width / 4, (box.y + bottom) / 2)
  await page.clock.fastForward('01:00')
  assert.deepEqual(await preview.boundingBox(), frozen)

  await text.hover()
  await page.mouse.wheel(0, await text.evaluate(el => el.scrollHeight))
  await t.waitFor(async () => assert.ok(await text.evaluate(el =>
    el.scrollTop > 0 && Math.ceil(el.scrollTop + el.clientHeight) >= el.scrollHeight)))
  await page.clock.fastForward('01:00')
  assert.deepEqual(await preview.boundingBox(), frozen)
  assert.deepEqual(await card.boundingBox(), box)

  // Start on the final line and drag beyond the preview's proximity boundary.
  const line = await text.evaluate(el => {
    const range = document.createRange()
    range.selectNodeContents(el)
    return [...range.getClientRects()].at(-1).toJSON()
  })
  const y = line.y + line.height / 2
  await page.mouse.move(line.x + 1, y)
  await page.mouse.down()
  const outside = frozen.x + frozen.width + box.width / 4
  await page.mouse.move(outside, y, { steps: 5 })
  assert.ok(await preview.isVisible())
  await page.mouse.up()
  // Capture Chromium's native copy event without changing the system clipboard.
  await page.evaluate(() => document.addEventListener('copy', event => {
    event.preventDefault()
    window.copied = window.getSelection().toString()
  }, { capture: true, once: true }))
  await page.keyboard.press('ControlOrMeta+c')
  assert.equal(await page.evaluate(() => window.copied), lastLine)
  assert.deepEqual(await card.boundingBox(), box)
  await page.mouse.move(outside + 1, y)
  assert.equal(await preview.isVisible(), false)
})

test('dragging down across the card keeps the selected output clear of underlying activity', async t => {
  const { page, card, preview } = await checkout(t, lastLine)
  const box = await card.boundingBox()
  await page.mouse.move(box.x + box.width / 3, box.y + 2)
  await preview.waitFor()
  const line = await preview.getByText(lastLine, { exact: true }).boundingBox()
  const log = await card.getByRole('region', { name: 'Review activity' }).boundingBox()
  const x = line.x + line.width / 2
  const y = line.y + line.height / 2
  await page.mouse.move(line.x + 1, y)
  await page.mouse.down()
  await page.mouse.move(x, y, { steps: 3 })
  await page.mouse.move(x, log.y + log.height / 2, { steps: 5 })
  await page.mouse.up()
  assert.equal(await page.evaluate(() => window.getSelection().toString()), lastLine)
})

test('an output clamped inside the card at the top right is still reachable across the card edge', async t => {
  const { page, card, preview } = await checkout(t, lastLine)
  const canvas = await page.getByRole('application').boundingBox()
  const original = await card.boundingBox()
  const dx = canvas.x + canvas.width - 8 - (original.x + original.width)
  const dy = canvas.y + 8 - original.y
  const start = { x: canvas.x + 20, y: canvas.y + canvas.height - 140 }
  await page.keyboard.down('Space')
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(start.x + dx, start.y + dy, { steps: 6 })
  await page.mouse.up()
  await page.keyboard.up('Space')

  const box = await card.boundingBox()
  const x = box.x + box.width / 2
  await page.mouse.move(x, box.y + 20)
  await preview.waitFor()
  const line = await preview.getByText(lastLine, { exact: true }).boundingBox()
  await page.mouse.move(x, box.y - 3)
  await page.mouse.move(x, box.y + 1)
  const y = line.y + line.height / 2
  await page.mouse.move(line.x + 1, y, { steps: 12 })
  await page.mouse.down()
  await page.mouse.move(line.x + line.width / 2, y, { steps: 6 })
  await page.mouse.up()
  assert.equal(await page.evaluate(() => window.getSelection().toString()), lastLine)
})

test('proximity only keeps an existing preview open and leaving the boundary dismisses it immediately', async t => {
  const { page, card, preview } = await checkout(t)
  const box = await card.boundingBox()
  const y = box.y + box.height / 4
  await page.mouse.move(box.x - 2, y)
  assert.equal(await preview.isVisible(), false)
  await page.mouse.move(box.x + 2, y)
  await preview.waitFor()
  await page.mouse.move(box.x - 2, y)
  assert.ok(await preview.isVisible())
  await page.mouse.move(box.x - box.width / 4, y)
  assert.equal(await preview.isVisible(), false)
})

test('blank results, failures and the whole subagent strip are outside the completed output target', async t => {
  const { page, button, card, row, preview } = await checkout(t)
  for (const name of ['Draft', 'Send']) {
    await button(name).getByRole('heading').hover()
    assert.equal(await preview.isVisible(), false)
  }
  const robots = row.getByRole('button')
  const first = await robots.first().boundingBox()
  const second = await robots.last().boundingBox()
  const gap = (first.x + first.width + second.x) / 2
  for (const x of [gap, first.x + first.width / 2]) {
    await card.getByRole('heading').hover()
    await preview.waitFor()
    await page.mouse.move(x, first.y + first.height / 2)
    assert.equal(await preview.isVisible(), false)
  }
})

test('embedded and outside rows replace completed output with a tooltip only over a robot', async t => {
  const nodes = [
    { id: 'review', title: 'Review', instruction: 'Check checkout.', x: 0, y: 0 },
    { id: 'build', title: 'Build', instruction: 'Build landing page.', x: 0, y: 176 },
  ]
  const names = ['Cart', 'Payment', 'Tax', 'Receipt', 'Address', 'Discounts', 'Shipping']
  const { page, button } = await openCanvas(t, {
    graph: { title: 'Storefront', nodes, edges: [] },
    run: { mode: 'run', status: 'completed', dispatchId: 'run' },
    progress: nodes.map(({ id }) => ({ nodeId: id, status: 'completed', output: lastLine })),
    activity: nodes.flatMap(({ id }) => names.map(name => lifecycle(id, id + '-attempt', name, name, 'completed'))),
  })
  const output = page.getByRole('region', { name: 'Completed node output' })
  const tip = page.getByRole('tooltip')
  for (const { title } of nodes) {
    const card = button(title)
    const row = page.getByRole('group', { name: title + ' subagents' })
    const cart = row.getByRole('button', { name: 'Cart, Completed' })
    const more = row.getByRole('button', { name: /Show all/ })
    const strip = await row.boundingBox()
    const parent = await card.boundingBox()
    assert.equal(strip.y < parent.y + parent.height, title === 'Review')
    const first = await cart.boundingBox()
    const second = await row.getByRole('button', { name: 'Payment, Completed' }).boundingBox()
    const gap = (first.x + first.width + second.x) / 2
    const y = first.y + first.height / 2

    await card.getByRole('heading').hover()
    assert.ok(await output.isVisible())
    await cart.hover()
    assert.equal(await output.isVisible(), false)
    assert.ok(await tip.getByText('Cart', { exact: true }).isVisible())
    const before = await tip.boundingBox()
    await page.mouse.move(first.x + first.width / 4, first.y + first.height / 4)
    const after = await tip.boundingBox()
    assert.ok(after.x < before.x && after.y < before.y)

    // Moving into the tooltip itself must reach the completed card underneath.
    await page.mouse.move(after.x + after.width / 2, after.y + after.height / 4)
    assert.equal(await tip.isVisible(), false)
    assert.ok(await output.isVisible())
    await cart.hover()
    assert.ok(await tip.isVisible())
    await page.mouse.move(gap, y)
    assert.equal(await tip.isVisible(), false)
    assert.equal(await output.isVisible(), false)

    // Cross directly from the card into the divider or branches, gap and overflow.
    for (const move of [
      () => page.mouse.move(gap, strip.y + 1),
      () => page.mouse.move(gap, y),
      () => more.hover(),
    ]) {
      await card.getByRole('heading').hover()
      assert.ok(await output.isVisible())
      await move()
      assert.equal(await output.isVisible(), false)
      assert.equal(await tip.isVisible(), false)
    }
    await more.click()
    assert.equal(await more.getAttribute('aria-expanded'), 'true')
    await cart.hover()
    assert.ok(await tip.isVisible())
    await cart.click()
    assert.equal(await tip.isVisible(), false)
    assert.equal(await cart.getAttribute('aria-pressed'), 'true')
    await cart.click()
  }
})
