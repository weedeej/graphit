// Run node tests/retry-preview.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/renderer.tsx', import.meta.url))],
  bundle: true, write: false, outdir: '.', loader: { '.woff2': 'dataurl' },
})

const task = (id, x, y) => ({ id, title: id, instruction: id + ' release notes.', x, y })
const edge = (source, target) => ({ source, target })
const changed = (before, after) => new Set(Object.keys(before).filter(name => after[name] !== before[name]))
const graph = {
  title: 'Release',
  nodes: [
    task('Draft', 0, 128), task('Review', 414, 0), task('Check', 414, 256),
    task('Merge', 828, 128), task('Publish', 1242, 128), task('Archive', 1656, 128),
  ],
  edges: [
    edge('Draft', 'Review'), edge('Draft', 'Check'), edge('Review', 'Merge'), edge('Check', 'Merge'),
    edge('Merge', 'Publish'), edge('Publish', 'Archive'),
  ],
}

async function editor(t, colorScheme) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ colorScheme })
  await installCanvas(page, graph)
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.evaluate(() => {
    window.graphit.connect = async () => {
      const library = await window.graphit.load()
      library.canvases[0].progress = ['Draft', 'Review', 'Check', 'Merge', 'Publish'].map(nodeId => ({
        nodeId, status: nodeId === 'Publish' ? 'failed' : 'completed', output: nodeId + ' result',
      }))
      return library
    }
    window.runs = []
    window.graphit.run = async (graph, id, mode) => { window.runs.push(mode) }
  })
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const button = name => page.getByRole('button', { name, exact: true })
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const retry = button('Retry node')
  await button('Review').click()
  await retry.waitFor()
  const cards = page.locator('.canvas').getByRole('article')
  const statuses = () => cards.evaluateAll(tasks => Object.fromEntries(tasks.map(task =>
    [task.querySelector('h2').textContent, task.querySelector('.status').ariaLabel])))
  return { page, button, inspector, retry, cards, statuses }
}

test('renaming completed and failed nodes keeps results, Retry and Resume through undo and redo', async t => {
  const { page, button, inspector, retry, statuses } = await editor(t)
  const title = inspector.getByLabel('Title', { exact: true })
  const saved = await statuses()
  const { Review, ...rest } = saved
  const renamed = { ...rest, 'Copy edit': Review }
  await title.fill('Copy edit')
  assert.deepEqual(await statuses(), renamed)
  assert.ok(await inspector.getByText('Review result', { exact: true }).isVisible())
  assert.ok(await retry.isEnabled())
  await button('Undo').click()
  assert.deepEqual(await statuses(), saved)
  await button('Redo').click()
  assert.deepEqual(await statuses(), renamed)
  await button('Merge').click()
  assert.ok(await inspector.getByText('Merge result', { exact: true }).isVisible())
  await button('Publish').click()
  await title.fill('Release notes')
  assert.ok(await inspector.getByText('Publish result', { exact: true }).isVisible())
  assert.ok(await retry.isEnabled())
  assert.equal((await statuses())['Release notes'], 'Failed')
  assert.deepEqual(await page.evaluate(() => window.saved.nodes.map(n => n.title)),
    ['Draft', 'Copy edit', 'Check', 'Merge', 'Release notes', 'Archive'])
  await button('Resume').click()
  assert.deepEqual(await page.evaluate(() => window.runs), ['resume'])
  await button('Copy edit').click()
  assert.ok(await inspector.getByText('Review result', { exact: true }).isVisible())
})

test('editing instructions clears the edited branch and its dependents but keeps independent progress', async t => {
  const { button, inspector, retry, statuses } = await editor(t)
  const saved = await statuses()
  await inspector.getByLabel('Instructions').fill('Review the translations.')
  assert.deepEqual(await statuses(), { ...saved, Review: 'Ready', Merge: 'Ready', Publish: 'Ready' })
  assert.equal(await retry.isVisible(), false)
  await button('Check').click()
  assert.ok(await inspector.getByText('Check result', { exact: true }).isVisible())
  assert.ok(await retry.isEnabled())
  assert.ok(await button('Resume').isEnabled())
})

for (const colorScheme of ['light', 'dark']) {
  test(`${colorScheme} Retry hover and keyboard focus preview only the saved results a click clears`, async t => {
    const { page, button, inspector, retry, cards, statuses } = await editor(t, colorScheme)
    const marks = () => cards.evaluateAll(tasks => Object.fromEntries(tasks.map(task =>
      [task.querySelector('h2').textContent, getComputedStyle(task, '::before').boxShadow])))
    const before = await marks()
    const saved = await statuses()
    await retry.hover()
    const preview = await marks()
    const highlighted = changed(before, preview)
    assert.deepEqual(highlighted, new Set(['Review', 'Merge', 'Publish']))
    for (const name of highlighted) assert.match(preview[name], /inset/)
    assert.deepEqual(await statuses(), saved)
    await button('Set as Start Node').hover()
    assert.deepEqual(await marks(), before)
    await button('Set as Start Node').press('Shift+Tab')
    assert.deepEqual(await marks(), preview)
    assert.deepEqual(await statuses(), saved)
    await page.keyboard.press('Tab')
    assert.deepEqual(await marks(), before)
    assert.ok(await inspector.getByText('Review result', { exact: true }).isVisible())
    assert.deepEqual(await page.evaluate(() => [window.runs, window.saved]), [[], undefined])

    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    assert.deepEqual(await page.evaluate(() => window.runs), [{ retry: 'Review' }])
    assert.deepEqual(changed(saved, await statuses()), highlighted)
    await button('Check').click()
    assert.ok(await inspector.getByText('Check result', { exact: true }).isVisible())
  })
}
