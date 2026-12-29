// Run node --test tests/subagent-selection.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { lifecycle, openCanvas } from './subagent-canvas.mjs'

const now = Date.now()
const ago = seconds => now - seconds * 1000
const hero = { ...lifecycle('build', 'page', 'layout', 'Hero layout', 'running', true), startedAt: ago(84) }
const copy = { ...lifecycle('build', 'page', 'copy', 'Hero layout copy', 'completed'),
  startedAt: ago(67), endedAt: ago(22) }
const cart = { ...lifecycle('review', 'checkout', 'layout', 'Cart', 'completed'),
  startedAt: ago(139), endedAt: ago(97) }

function note(worker, id, text) {
  const { nodeId, attemptId, subagent: { id: workerId, name, state } } = worker
  return { nodeId, attemptId, id: worker.id + ':' + id, kind: 'commentary',
    text: 'Subagent ' + name + ' · ' + text, subagent: { id: workerId, name, state } }
}

async function storefront(t) {
  const { page, button, log } = await openCanvas(t, {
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
    activity: [
      cart, note(cart, 'result', 'The cart checks passed.'),
      { nodeId: 'build', attemptId: 'page', id: 'run:page:brief', kind: 'tool', text: 'Read design brief' },
      hero, copy, note(copy, 'result', 'Headline approved.'),
      { ...note(hero, 'edit', 'Edit hero.css'), kind: 'tool', status: 'completed', startedAt: ago(17), endedAt: ago(12) },
      note(hero, 'message', 'Checking the mobile layout.'),
    ],
  })
  await page.clock.setFixedTime(now)
  const panel = name => page.getByRole('complementary', { name, exact: true })
  return { page, button, log, panel, layout: button('Hero layout, In progress') }
}

test('switching robots, nodes and Activity preserves the parent log and shows only the selected worker', async t => {
  const { button, log, panel, layout } = await storefront(t)
  const card = log('Build landing page')
  const parent = panel('Node').getByRole('log')
  const detail = panel('Hero layout')
  const sibling = button('Hero layout copy, Completed')
  const combined = panel('Activity')
  await card.getByLabel('Duration, 1m 24s').waitFor()
  const before = await card.innerText()
  await button('Build landing page').getByRole('heading').click()
  const history = await parent.innerText()
  assert.match(history, /Read design brief/)
  assert.match(history, /Headline approved/)
  assert.match(history, /Checking the mobile layout/)
  assert.doesNotMatch(history, /cart checks/)

  await layout.click()
  await detail.getByRole('img', { name: 'Streaming' }).waitFor()
  assert.equal(await parent.isVisible(), false)
  await sibling.hover()
  assert.equal(await layout.getAttribute('aria-pressed'), 'true')
  assert.equal(await sibling.getAttribute('aria-pressed'), 'false')
  assert.match(await detail.innerText(), /In progress/)
  assert.deepEqual(await detail.getByLabel(/^Duration, /).allInnerTexts(), ['1m 24s', '5s'])
  assert.equal((await detail.getByRole('log').innerText()).replace(/\s+/g, ' '),
    'Edit hero.css 5s Checking the mobile layout.')
  assert.equal(await card.innerText(), before)

  await sibling.click()
  const other = panel('Hero layout copy')
  await other.getByLabel('Duration, 45s').waitFor()
  assert.match(await other.innerText(), /Completed/)
  assert.equal(await other.getByLabel('Streaming').count(), 0)
  assert.equal(await other.getByRole('log').innerText(), 'Headline approved.')
  assert.equal(await detail.isVisible(), false)
  assert.equal(await layout.getAttribute('aria-pressed'), 'false')
  await sibling.click()
  await other.waitFor({ state: 'hidden' })
  assert.equal(await sibling.getAttribute('aria-pressed'), 'false')

  await layout.click()
  await button('Cart, Completed').click()
  await panel('Cart').getByLabel('Duration, 42s').waitFor()
  assert.equal(await panel('Cart').getByRole('log').innerText(), 'The cart checks passed.')
  assert.equal(await detail.isVisible(), false)
  await button('Activity').click()
  const all = await combined.getByRole('log').innerText()
  assert.match(all, /cart checks/)
  assert.match(all, /Read design brief/)
  assert.match(all, /Headline approved/)
  assert.match(all, /Checking the mobile layout/)
  assert.equal(await panel('Cart').isVisible(), false)
  await layout.click()
  await detail.waitFor()
  assert.equal(await combined.isVisible(), false)
  await button('Build landing page').getByRole('heading').click()
  assert.equal(await parent.innerText(), history)
  assert.equal(await card.innerText(), before)
  assert.equal(await detail.isVisible(), false)
  assert.equal(await layout.getAttribute('aria-pressed'), 'false')
})

test('a live worker log follows new entries until scrolled away and keeps its final duration', async t => {
  const { page, panel, layout, log: cardLog } = await storefront(t)
  await layout.click()
  const detail = panel('Hero layout')
  const log = detail.getByRole('log')
  const send = item => page.evaluate(entry => window.activity(entry), item)
  const atBottom = async () => {
    const [top, bottom] = await log.evaluate(el => [el.scrollTop, el.scrollHeight - el.clientHeight])
    assert.ok(bottom > 0)
    assert.equal(top, bottom)
  }
  const report = 'The headline wraps above the image on narrow screens.\n\n'.repeat(30)
  async function stream(...paragraphs) {
    await send(note(hero, 'message', report + paragraphs.join('\n\n')))
    await log.getByText(paragraphs.at(-1), { exact: true }).waitFor()
  }
  await stream('Checking the image.')
  await atBottom()
  await log.press('Home')
  await t.waitFor(async () => assert.equal(await log.evaluate(el => el.scrollTop), 0))
  await stream('Checking the image.', 'Checking the headline.')
  assert.equal(await log.evaluate(el => el.scrollTop), 0)
  await log.press('End')
  await t.waitFor(atBottom)
  await send(note(hero, 'summary', 'The new layout fits.'))
  await log.getByText('The new layout fits.').waitFor()
  await atBottom()

  await send({ ...hero, subagent: { ...hero.subagent, streaming: false } })
  await detail.getByLabel('Streaming').waitFor({ state: 'hidden' })
  assert.match(await detail.innerText(), /In progress/)
  await page.clock.setFixedTime(now + 3000)
  await detail.getByLabel('Duration, 1m 27s').waitFor()
  await send({ ...lifecycle('build', 'page', 'layout', 'Hero layout', 'completed'),
    startedAt: hero.startedAt, endedAt: now + 3000 })
  await detail.getByText('Completed', { exact: true }).waitFor()
  await page.clock.setFixedTime(now + 60_000)
  await send({ nodeId: 'build', attemptId: 'page', id: 'run:page:verify', kind: 'tool', text: 'Verify assembled page' })
  await cardLog('Build landing page').getByText('Verify assembled page').waitFor()
  assert.doesNotMatch(await log.innerText(), /Verify assembled page/)
  assert.equal(await detail.getByLabel('Streaming').count(), 0)
  assert.deepEqual(await detail.getByLabel(/^Duration, /).allInnerTexts(), ['1m 27s', '5s'])
  assert.ok(await log.getByText('The new layout fits.').isVisible())
})
