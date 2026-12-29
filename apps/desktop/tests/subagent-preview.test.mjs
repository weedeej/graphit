// Run node --test tests/subagent-preview.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { lifecycle, openCanvas } from './subagent-canvas.mjs'

const now = Date.now()
const ago = seconds => now - seconds * 1000
const hero = { ...lifecycle('build', 'page', 'layout', 'Hero layout', 'running', true), startedAt: ago(84) }
const cart = { ...lifecycle('review', 'checkout', 'layout', 'Cart', 'completed'),
  startedAt: ago(139), endedAt: ago(97) }

function entry(worker, id, text, tool) {
  const { nodeId, attemptId, subagent: { id: workerId, name, state } } = worker
  return { nodeId, attemptId, id: worker.id + ':' + id, kind: tool ? 'tool' : 'commentary',
    text: 'Subagent ' + name + ' · ' + text, subagent: { id: workerId, name, state }, ...tool }
}

const edit = entry(hero, 'edit', 'Edit hero.css', { status: 'completed', startedAt: ago(17), endedAt: ago(12),
  editedPaths: ['/private/hero.css'] })
const command = entry(hero, 'test', 'Run npm test', { status: 'running', startedAt: ago(12) })
const durations = scope => scope.getByLabel(/^Duration, /).allInnerTexts()
const text = async scope => (await scope.innerText()).replace(/\s+/g, ' ').trim()

async function storefront(t, activity) {
  const { page, button } = await openCanvas(t, {
    graph: {
      title: 'Storefront',
      nodes: [
        { id: 'review', title: 'Review checkout', instruction: 'Check the cart.', x: 0, y: 0 },
        { id: 'build', title: 'Build landing page', instruction: 'Assemble sections.', x: 414, y: 0 },
      ],
      edges: [{ source: 'review', target: 'build' }],
    },
    run: { mode: 'run', status: 'running', dispatchId: 'run' },
    progress: [{ nodeId: 'review', status: 'completed' }, { nodeId: 'build', status: 'running' }],
    activity: [cart, entry(cart, 'result', 'The cart checks passed.'), hero, ...activity],
  })
  await page.clock.setFixedTime(now)
  const panel = name => page.getByRole('complementary', { name, exact: true })
  const send = item => page.evaluate(row => window.activity(row), item)
  return { page, button, panel, send, preview: page.getByRole('tooltip') }
}

test('hover shows recent public activity without changing the clicked robot or its full log', async t => {
  const { button, panel, preview } = await storefront(t, [
    entry(hero, 'read', 'Read Hero.tsx', { status: 'completed' }),
    entry(hero, 'spacing', 'I found the spacing rule.'),
    entry(hero, 'headline', 'The headline wraps above the image.'),
    edit, command, entry(hero, 'message', 'Checking the mobile layout.'),
  ])
  const layout = button('Hero layout, In progress')
  const checkout = button('Cart, Completed')
  const log = panel('Hero layout').getByRole('log')
  await layout.click()
  const recent = 'I found the spacing rule. The headline wraps above the image. ' +
    'Edit hero.css 5s Run npm test 12s Checking the mobile layout.'
  const history = 'Read Hero.tsx ' + recent
  assert.equal(await text(log), history)

  await checkout.hover()
  assert.equal(await text(preview), 'Cart Completed 42s The cart checks passed.')
  assert.equal(await preview.getByLabel('Streaming').count(), 0)
  assert.equal(await layout.getAttribute('aria-pressed'), 'true')
  assert.equal(await checkout.getAttribute('aria-pressed'), 'false')
  assert.equal(await text(log), history)

  await checkout.click()
  await preview.waitFor({ state: 'hidden' })
  assert.equal(await text(panel('Cart').getByRole('log')), 'The cart checks passed.')
  await layout.hover()
  await preview.getByRole('img', { name: 'Streaming' }).waitFor()
  assert.equal(await text(preview), 'Hero layout In progress 1m 24s ' + recent)
  assert.equal(await checkout.getAttribute('aria-pressed'), 'true')
  assert.equal(await text(panel('Cart').getByRole('log')), 'The cart checks passed.')
  await layout.click()
  await preview.waitFor({ state: 'hidden' })
  assert.equal(await text(log), history)
})

test('pausing and resuming commentary keeps the same recent records in the robot preview', async t => {
  const { button, preview, send } = await storefront(t, [
    entry(hero, 'search', 'Search files', { status: 'completed' }),
    entry(hero, 'read', 'Read Hero.tsx', { status: 'completed' }),
    entry(hero, 'headline', 'The headline wraps.'),
    edit, command, entry(hero, 'message', 'Checking the layout.'),
  ])
  await button('Hero layout, In progress').hover()
  const streaming = preview.getByRole('img', { name: 'Streaming' })
  await streaming.waitFor()
  const recent = 'Hero layout In progress 1m 24s Read Hero.tsx The headline wraps. ' +
    'Edit hero.css 5s Run npm test 12s Checking the layout.'
  assert.equal(await text(preview), recent)

  await send({ ...hero, subagent: { ...hero.subagent, streaming: false } })
  await streaming.waitFor({ state: 'hidden' })
  assert.equal(await text(preview), recent)

  await send(hero)
  await streaming.waitFor()
  assert.equal(await text(preview), recent)
})

test('returning from Fit graph reopens the same robot preview and Escape hides it until exit', async t => {
  const { page, button, panel, preview } = await storefront(t, [])
  const layout = button('Hero layout, In progress')
  const checkout = button('Cart, Completed')
  const cartTitle = preview.getByRole('heading', { name: 'Cart' })
  await layout.click()
  await panel('Hero layout').waitFor()
  await checkout.hover()
  await cartTitle.waitFor()
  await button('Fit graph').click()
  await preview.waitFor({ state: 'hidden' })
  await checkout.hover()
  await cartTitle.waitFor()

  await page.keyboard.press('Escape')
  await preview.waitFor({ state: 'hidden' })
  const { x, y, width, height } = await checkout.boundingBox()
  await page.mouse.move(x + width / 3, y + height / 2)
  assert.equal(await preview.isVisible(), false)
  await button('Review checkout').getByRole('heading').hover()
  await checkout.hover()
  await cartTitle.waitFor()
  assert.equal(await layout.getAttribute('aria-pressed'), 'true')
  assert.ok(await panel('Hero layout').isVisible())
})

test('the hovered worker follows live commentary, tool timing and outcome alongside its sidebar', async t => {
  const peer = lifecycle('build', 'page', 'copy', 'Hero layout', 'running')
  const { page, button, panel, preview, send } = await storefront(t, [
    edit, command, entry(hero, 'message', 'Checking the mobile layout.'),
    peer, entry(peer, 'message', 'Checking the copy.'),
  ])
  const robots = button('Hero layout, In progress')
  await robots.first().click()
  const detail = panel('Hero layout')
  await detail.getByRole('img', { name: 'Streaming' }).waitFor()
  await robots.last().hover()
  assert.equal(await text(preview), 'Hero layout In progress Checking the copy.')
  assert.match(await text(detail), /Checking the mobile layout/)
  await robots.first().hover()
  await preview.getByRole('img', { name: 'Streaming' }).waitFor()
  await page.clock.setFixedTime(now + 3000)
  await send(entry(hero, 'message', 'Checking [mobile](https://example.org) and <img src="hero.png">.'))
  for (const view of [preview, detail]) {
    await view.getByText('Checking mobile (https://example.org) and <img src="hero.png">.').waitFor()
    await view.getByLabel('Duration, 1m 27s').waitFor()
    assert.deepEqual(await durations(view), ['1m 27s', '5s', '15s'])
    assert.doesNotMatch(await text(view), /private|Checking the mobile layout|Checking the copy/)
    assert.equal(await view.locator('img, a').count(), 0)
    assert.ok(await view.getByRole('img', { name: 'Running' }).isVisible())
  }

  const report = 'The headline wraps above the image on narrow screens.\n\n'.repeat(10)
  await send(entry(hero, 'report', report + 'The mobile check failed.'))
  const latest = await preview.getByText('The mobile check failed.', { exact: true }).boundingBox()
  const box = await preview.boundingBox()
  assert.ok(latest.y >= box.y && latest.y + latest.height <= box.y + box.height)

  await send({ ...command, status: 'failed', endedAt: now + 3000 })
  await send({ ...lifecycle('build', 'page', 'layout', 'Hero layout', 'failed'),
    startedAt: hero.startedAt, endedAt: now + 3000 })
  await preview.getByText('Failed', { exact: true }).waitFor()
  await page.clock.setFixedTime(now + 60_000)
  await send(entry(peer, 'message', 'Copy finished.'))
  for (const view of [preview, detail]) {
    assert.ok(await view.getByText('Failed', { exact: true }).isVisible())
    assert.ok(await view.getByRole('img', { name: 'Failed' }).isVisible())
    assert.equal(await view.getByLabel('Streaming').count(), 0)
    assert.deepEqual(await durations(view), ['1m 27s', '5s', '15s'])
    assert.doesNotMatch(await text(view), /Copy finished/)
  }
})
