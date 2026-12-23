// After npm run build, run node tests/addition-pulse.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'

test('new AI cards pulse at run completion until hovered individually', async (t) => {
  const browser = process.env.CDP_URL
    ? await chromium.connectOverCDP(process.env.CDP_URL)
    : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ reducedMotion: 'no-preference' })
  await page.addInitScript(() => {
    const graph = {
      title: 'Invoices',
      nodes: [
        { id: 'load', title: 'Import', instruction: 'Read invoices.', x: 0, y: 0 },
        { id: 'sum', title: 'Total', instruction: 'Sum invoices.', x: 414, y: 0 },
        { id: 'old', title: 'Log', instruction: 'Logged errors.', additionOf: 'load', x: 414, y: 256 },
      ],
      edges: [{ source: 'load', target: 'sum' }, { source: 'load', target: 'old' }],
    }
    let progress
    window.graphit = {
      load: async () => ({ workspace: 'Invoices', graph }),
      save: async () => {},
      onProgress: (callback) => { progress = callback; return () => {} },
      run: async () => {
        progress({ nodeId: 'load', status: 'completed', additions: [
          { title: 'Duplicates', description: 'Skipped repeated IDs.' },
        ] })
        progress({ nodeId: 'sum', status: 'running' })
        await new Promise((resolve) => { window.finishRun = resolve })
        progress({ nodeId: 'sum', status: 'completed', additions: [
          { title: 'Report', description: 'Saved the totals.' },
        ] })
      },
    }
  })
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const expectCard = (name, pulsing, hovered = false) => t.waitFor(async () => {
    const state = await button(name).evaluate((card) => ({
      hovered: card.matches(':hover'),
      pulsing: card.getAnimations({ subtree: true }).some((animation) =>
        animation.playState === 'running' && animation.effect.getComputedTiming().iterations > 1),
    }))
    assert.deepEqual(state, { pulsing, hovered }, name)
  })

  await expectCard('Log', false)
  await button('Read-only').click()
  await button('File write').click()
  await button('Run').click()
  await button('Stop').waitFor()
  await expectCard('Duplicates', false)

  await page.evaluate(() => window.finishRun())
  await button('Run').waitFor()
  await expectCard('Duplicates', true)
  await expectCard('Report', true)
  for (const title of ['Import', 'Total', 'Log']) await expectCard(title, false)

  await button('Duplicates').hover()
  await expectCard('Duplicates', false, true)
  await expectCard('Report', true)
  await button('Report').hover()
  await expectCard('Duplicates', false)
  await expectCard('Report', false, true)
  await button('Run').hover()
  await expectCard('Report', false)
})
