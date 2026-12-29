// Run node tests/tab-navigation.test.mjs with Playwright Chromium installed.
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

async function editor(t) {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await installCanvas(page, {
    title: 'Plan', nodes: [{ id: 'start', title: 'Draft', instruction: 'Write notes', x: 0, y: 0 }], edges: [],
  })
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.evaluate(async () => {
    const session = await window.graphit.load()
    const [first] = session.canvases
    for (const title of ['Notes', 'Review']) {
      session.canvases.push({ ...first, id: title, graph: { ...first.graph, title } })
      session.tabs.push(title)
    }
    window.graphit.connect = async () => session
    window.graphit.onChatProgress = () => () => {}
  })
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const button = name => page.getByRole('button', { name, exact: true })
  const tab = (name, selected) => page.getByRole('tab', { name, selected, exact: true })
  await tab('Plan', true).waitFor()
  return { page, button, tab }
}

test('canvas and node edits survive keyboard navigation while chat drafts and IME keep their focus', async t => {
  const { page, button, tab } = await editor(t)
  const title = page.getByLabel('Canvas title', { exact: true })
  await title.fill('Release')
  await title.press('Control+PageDown')
  await tab('Notes', true).waitFor()
  await page.keyboard.press('Control+Tab')
  await tab('Release', true).waitFor()
  await button('Draft').click()
  const node = page.getByLabel('Title', { exact: true })
  await node.fill('Draft notes')
  await node.press('Control+Tab')
  await tab('Notes', true).waitFor()
  await page.keyboard.press('Control+Tab')
  assert.equal(await node.inputValue(), 'Draft notes')
  const instructions = page.getByLabel('Instructions', { exact: true })
  await instructions.fill('Unfinished')
  await instructions.press('Control+a')
  await page.keyboard.type('Ready')
  await instructions.dispatchEvent('keydown', { ctrlKey: true, key: 'w', isComposing: true })
  assert.equal(await instructions.inputValue(), 'Ready')
  await instructions.press('Control+w')
  await tab('Release').waitFor({ state: 'detached' })
  await page.keyboard.press('Control+Shift+t')
  await tab('Release', true).waitFor()
  assert.equal(await instructions.inputValue(), 'Ready')

  await button('Quick Chat for Example').click()
  const message = page.getByRole('textbox', { name: 'Message' })
  await message.fill('Unsent')
  await message.press('Control+Tab')
  await page.keyboard.press('Control+w')
  assert.equal(await message.inputValue(), 'Unsent')
  assert.ok(await message.evaluate(field => field === document.activeElement))
  assert.ok(await tab('Release', true).isVisible())
  assert.equal(await page.getByRole('tab').count(), 3)
})

test('reopen restores pin and position, skips tabs opened from the sidebar and unwinds a bulk close', async t => {
  const { page, button, tab } = await editor(t)
  const action = async (name, item) => {
    await tab(name).click({ button: 'right' })
    await page.getByRole('menuitem', { name: item, exact: true }).click()
  }
  async function reopen(name) {
    await page.keyboard.press('Control+Shift+t')
    await tab(name, true).waitFor()
  }
  await action('Notes', 'Pin Tab')
  await tab('Notes').click({ button: 'middle' })
  await tab('Notes').waitFor({ state: 'detached' })
  await reopen('Notes')
  await action('Notes', 'Close All Unpinned')
  await tab('Review').waitFor({ state: 'detached' })
  assert.ok(await tab('Notes', true).isVisible())
  await reopen('Review')
  await reopen('Plan')
  assert.deepEqual(await page.getByRole('tab').evaluateAll(tabs => tabs.map(tab => tab.ariaLabel)), ['Notes', 'Plan', 'Review'])

  await button('Close Plan').click()
  await button('Close Review').click()
  await button('Review').click()
  await reopen('Plan')
  await page.keyboard.press('Control+Shift+t')
  assert.ok(await tab('Plan', true).isVisible())
})
