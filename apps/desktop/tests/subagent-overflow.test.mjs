// Run node --test tests/subagent-overflow.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { lifecycle, openCanvas } from './subagent-canvas.mjs'

const agent = (...args) => lifecycle('Review', 'draft', ...args)
const note = (id, text) => ({
  nodeId: 'Review', attemptId: 'draft', id: 'run:draft:note-' + id, kind: 'commentary',
  text: 'Subagent Ada · ' + text, subagent: { id, name: 'Ada', state: 'running' },
})

async function review(t, activity, { publishY = 256 } = {}) {
  const { page, button } = await openCanvas(t, {
    graph: {
      title: 'Release', edges: [], nodes: [
        { id: 'Review', title: 'Review', instruction: 'Check the draft.', x: 0, y: 0 },
        { id: 'Publish', title: 'Publish', instruction: 'Publish it.', x: 0, y: publishY },
      ],
    },
    run: { mode: 'run', status: 'running', dispatchId: 'run' },
    progress: [{ nodeId: 'Review', status: 'running' }, { nodeId: 'Publish', status: 'running' }],
    activity: [...activity, lifecycle('Publish', 'post', 'writer', 'Publisher', 'running')],
  })
  const row = page.getByRole('group', { name: 'Review subagents' })
  const more = row.getByRole('button', { name: 'Show all Review subagents' })
  const list = page.getByRole('complementary', { name: 'Subagents' }).getByRole('list', { name: 'Subagents' })
  const send = entry => page.evaluate(item => window.activity(item), entry)
  return { page, card: button('Review'), row, more, list, send }
}

test('the scrollable list shows every child of this parent with live arrivals, status and time', async t => {
  const workers = Array.from({ length: 24 }, (_, i) => agent(String(i), 'Reader ' + i, 'running'))
  const { page, row, more, list, send } = await review(t, workers)
  const now = Date.now()
  await page.clock.setFixedTime(now)
  await more.click()
  await list.waitFor()
  const entries = list.getByRole('button')
  assert.equal(await entries.count(), workers.length)
  for (const { subagent } of workers) {
    assert.ok(await list.getByRole('button', { name: subagent.name + ', In progress', exact: true }).isVisible())
  }
  const visible = await row.getByRole('button').count() - 1
  const startedAt = now - 31_000
  await send({ ...agent('links', 'Links', 'waiting'), startedAt })
  const links = list.getByRole('button', { name: 'Links, Waiting for input' })
  await links.getByLabel('Duration, 31s').waitFor()
  assert.equal(await entries.count(), workers.length + 1)
  assert.equal(await more.innerText(), '+' + (workers.length + 1 - visible))
  const bounds = await list.boundingBox()
  assert.ok((await links.boundingBox()).y >= bounds.y + bounds.height)
  await list.hover()
  await page.mouse.wheel(0, await list.evaluate(element => element.scrollHeight))
  await t.waitFor(async () => {
    const box = await links.boundingBox()
    assert.ok(box.y >= bounds.y && box.y + box.height <= bounds.y + bounds.height)
  })
  await page.clock.setFixedTime(now + 3000)
  await links.getByLabel('Duration, 34s').waitFor()
  await send({ ...agent('links', 'Links', 'completed'), startedAt, endedAt: now + 3000 })
  await list.getByRole('button', { name: 'Links, Completed' }).getByLabel('Duration, 34s').waitFor()
})

test('the list preview follows the pointer and shows live activity for the hovered child', async t => {
  const { page, more, list, send } = await review(t, [
    agent('writer', 'Ada', 'running'), note('writer', 'Editing the draft.'),
    ...['Cart', 'Tax', 'Payment', 'Shipping', 'Billing'].map(name => agent(name, name, 'completed')),
    agent('reviewer', 'Ada', 'running', true), note('reviewer', 'Checking the links.'),
  ])
  await more.click()
  const preview = page.getByRole('tooltip')
  const reviewer = list.getByRole('button', { name: 'Ada, In progress' }).last()
  await reviewer.hover()
  await preview.getByText('Checking the links.').waitFor()
  assert.ok(await preview.getByLabel('Streaming').isVisible())
  assert.doesNotMatch(await preview.innerText(), /draft/)
  const box = await reviewer.boundingBox()
  const first = await preview.boundingBox()
  assert.ok(first.x + first.width > box.x && first.x + first.width < box.x + box.width / 2)
  await page.mouse.move(box.x + box.width / 4, box.y + box.height / 2)
  await t.waitFor(async () => assert.ok((await preview.boundingBox()).x < first.x))
  await send(note('reviewer', 'All links work.'))
  await preview.getByText('All links work.').waitFor()
  assert.equal(await more.getAttribute('aria-expanded'), 'true')

  await page.keyboard.press('Escape')
  await preview.waitFor({ state: 'hidden' })
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  assert.equal(await preview.isVisible(), false)
  await list.getByRole('button', { name: 'Cart, Completed' }).hover()
  await preview.getByRole('heading', { name: 'Cart' }).waitFor()
  await page.getByRole('heading', { name: 'Subagents' }).hover()
  await preview.waitFor({ state: 'hidden' })
  await reviewer.hover()
  await preview.getByText('All links work.').waitFor()
  await reviewer.click()
  await page.getByRole('log', { name: 'Ada activity' }).getByText('All links work.').waitFor()
  assert.equal(await preview.isVisible(), false)
})

test('keyboard list previews dismiss on blur, scroll or Escape before the inspector closes', async t => {
  const workers = Array.from({ length: 24 }, (_, i) => agent(String(i), 'Reader ' + i, 'running'))
  const { page, more, list } = await review(t, workers)
  await page.emulateMedia({ colorScheme: 'dark' })
  await more.click()
  const close = page.getByRole('complementary', { name: 'Subagents' }).getByRole('button', { name: 'Close' })
  const first = list.getByRole('button').first()
  const preview = page.getByRole('tooltip')
  await close.press('Tab')
  await preview.getByRole('heading', { name: 'Reader 0' }).waitFor()
  assert.ok(await first.getAttribute('aria-describedby'))
  assert.equal(await first.getAttribute('aria-describedby'), await preview.getAttribute('id'))
  await page.keyboard.press('Shift+Tab')
  await preview.waitFor({ state: 'hidden' })
  assert.equal(await first.getAttribute('aria-describedby'), null)
  await page.keyboard.press('Tab')
  await preview.waitFor()
  await list.evaluate(el => { el.scrollTop = el.scrollHeight })
  await preview.waitFor({ state: 'hidden' })
  await page.keyboard.press('Tab')
  await preview.getByRole('heading', { name: 'Reader 1' }).waitFor()
  await page.keyboard.press('Escape')
  await preview.waitFor({ state: 'hidden' })
  assert.ok(await list.isVisible())
  await page.keyboard.press('Escape')
  await list.waitFor({ state: 'hidden' })
  assert.ok(await more.evaluate(el => el === document.activeElement))
})

test('an off-row child stays selected through a name collision, new activity and row reflow', async t => {
  const { page, card, row, more, list, send } = await review(t, [
    agent('writer', 'Ada', 'running'), note('writer', 'Editing the draft.'),
    ...['Cart', 'Tax', 'Payment', 'Shipping', 'Billing', 'Offers'].map(name => agent(name, name, 'completed')),
    agent('reviewer', 'Ada', 'waiting'), note('reviewer', 'Checking the links.'),
  ])
  await more.click()
  await list.waitFor()
  const count = await more.innerText()
  const reviewer = 'Ada, Waiting for input'
  assert.equal(await row.getByRole('button', { name: reviewer }).count(), 0)
  await list.getByRole('button', { name: reviewer }).click()
  const inspector = page.getByRole('complementary', { name: 'Ada', exact: true })
  const log = inspector.getByRole('log', { name: 'Ada activity' })
  await log.getByText('Checking the links.').waitFor()
  assert.equal(await list.isVisible(), false)
  assert.equal(await more.getAttribute('aria-expanded'), 'false')
  assert.equal(await more.innerText(), count)
  assert.equal(await more.getAttribute('aria-description'), null)
  assert.ok(await row.getByRole('button', { name: reviewer, pressed: true }).isVisible())

  await send(agent('reviewer', 'Ada', 'running', true))
  await send(note('writer', 'Draft revised.'))
  await send(note('reviewer', 'Checking the links again.'))
  await log.getByText('Checking the links again.').waitFor()
  const selected = row.getByRole('button', { name: 'Ada, In progress', pressed: true })
  await selected.getByLabel('Streaming').waitFor()
  assert.ok(await row.getByRole('button', { name: 'Ada, In progress', pressed: false }).isVisible())
  assert.doesNotMatch(await log.innerText(), /draft/i)

  const cardBottom = () => card.evaluate(element => element.getBoundingClientRect().bottom)
  assert.ok((await row.boundingBox()).y < await cardBottom())
  await send(agent('reviewer', 'Ada', 'completed'))
  await page.evaluate(() => window.progress({ nodeId: 'Review', status: 'failed' }))
  await t.waitFor(async () => assert.ok((await row.boundingBox()).y >= await cardBottom()))
  assert.ok(await row.getByRole('button', { name: 'Ada, Completed', pressed: true }).isVisible())
  assert.ok(await log.getByText('Checking the links again.').isVisible())
  assert.doesNotMatch(await log.innerText(), /draft/i)
})

test('the last visible child keeps its place on the canvas when new arrivals trigger overflow', async t => {
  const { page, row, more, send } = await review(t, [
    ...['Navigation', 'Product photos', 'Signup form', 'Hero layout'].map(name => agent(name, name, 'completed')),
    agent('pricing', 'Pricing', 'waiting'),
  ])
  const pricing = row.getByRole('button', { name: 'Pricing, Waiting for input' })
  await pricing.click()
  const inspector = page.getByRole('complementary', { name: 'Pricing' })
  await inspector.waitFor()
  assert.equal(await more.isVisible(), false)
  await send(agent('footer', 'Footer', 'running'))
  await more.waitFor()
  assert.equal(await pricing.getAttribute('aria-pressed'), 'true')
  assert.equal(await more.getAttribute('aria-description'), null)
  assert.ok(await inspector.isVisible())
})

// Click the center directly so Playwright cannot scroll or fall back to an exposed corner.
async function clickCenter(target) {
  const { x, y, width, height } = await target.boundingBox()
  await target.page().mouse.click(x + width / 2, y + height / 2)
}

test('both sibling rows stay clickable at Actual size and after Fit graph', async t => {
  const siblings = ['Review', 'Publish']
  const nodes = [
    { id: 'Start', title: 'Start', instruction: 'Collect the draft.', x: 0, y: 128 },
    ...siblings.map((id, i) => ({ id, title: id, instruction: 'Check the draft.', x: 414, y: 256 * i })),
  ]
  const workers = siblings.flatMap(id => Array.from({ length: 10 }, (_, i) =>
    lifecycle(id, id + '-attempt', String(i), id + ' worker ' + i, 'completed')))
  const { page, button } = await openCanvas(t, {
    graph: { title: 'Release', nodes, edges: siblings.map(target => ({ source: 'Start', target })) },
    run: { mode: 'run', status: 'completed', dispatchId: 'run' },
    progress: nodes.map(({ id }) => ({ nodeId: id, status: 'completed', output: 'Draft checked.\nChanges saved.' })),
    activity: workers,
  })
  const list = page.getByRole('list', { name: 'Subagents' })
  async function checkRows(actual) {
    for (const id of siblings) {
      const row = page.getByRole('group', { name: id + ' subagents' })
      const more = row.getByRole('button', { name: /Show all/ })
      const robot = row.getByRole('button', { name: id + ' worker 0, Completed' })
      await t.waitFor(async () => {
        const card = await button(id).boundingBox()
        const strip = await row.boundingBox()
        if (actual && id === 'Review') assert.ok(strip.y >= card.y && strip.y + strip.height <= card.y + card.height)
        else assert.equal(Math.round(strip.y), Math.round(card.y + card.height))
      })
      await clickCenter(robot)
      await page.getByRole('complementary', { name: id + ' worker 0' }).waitFor()
      await clickCenter(more)
      await list.getByRole('button', { name: id + ' worker 9, Completed' }).waitFor()
      await page.keyboard.press('Escape')
      await list.waitFor({ state: 'hidden' })
    }
  }
  await page.getByTitle('Actual size').click()
  await checkRows(true)
  await page.setViewportSize({ width: 1440, height: 580 })
  await button('Fit graph').click()
  await checkRows(false)
})

test('overflow and the promoted robot remain clickable at Actual size after resizing to the minimum window', async t => {
  const workers = Array.from({ length: 11 }, (_, i) => agent(String(i), 'Reader ' + i, 'running'))
  const { page, row, more, list } = await review(t, workers, { publishY: -176 })
  const inspector = page.getByRole('complementary', { name: /^Reader / })
  await page.getByTitle('Actual size').click()
  await row.getByRole('button').first().click()
  await inspector.waitFor()
  await page.setViewportSize({ width: 740, height: 480 })
  await t.waitFor(async () => {
    const box = await more.boundingBox()
    assert.ok(box.x + box.width <= (await inspector.boundingBox()).x)
  })

  await clickCenter(more)
  await list.waitFor()
  const name = 'Reader 10, In progress'
  await list.getByRole('button', { name }).click()
  const promoted = row.getByRole('button', { name, pressed: true })
  await promoted.waitFor()
  assert.ok(await inspector.isVisible())
  await clickCenter(promoted)
  await inspector.waitFor({ state: 'hidden' })
  assert.equal(await row.getByRole('button', { pressed: true }).count(), 0)
})

test('the rightmost robot can close its inspector when the zoomed card no longer fits beside it', async t => {
  const workers = ['Cart', 'Tax', 'Payment', 'Shipping', 'Billing'].map(name => agent(name, name, 'running'))
  const { page, row } = await review(t, workers)
  await page.setViewportSize({ width: 1024, height: 700 })
  await page.getByTitle('Actual size').click()
  const robot = row.getByRole('button', { name: 'Billing, In progress' })
  await robot.hover()
  await page.mouse.wheel(0, -page.viewportSize().height)
  await page.getByRole('button', { name: '250%' }).waitFor()
  await robot.click()
  const inspector = page.getByRole('complementary', { name: 'Billing' })
  await inspector.waitFor()
  const box = await robot.boundingBox()
  assert.ok(box.x + box.width <= (await inspector.boundingBox()).x)
  await clickCenter(robot)
  await inspector.waitFor({ state: 'hidden' })
  assert.equal(await robot.getAttribute('aria-pressed'), 'false')
})
