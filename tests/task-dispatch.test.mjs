import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

test('task matches respect saved overrides, Reset and Quick Chat follow-ups', async t => {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await installCanvas(page, {
    title: 'Release',
    nodes: [
      { id: 'a', title: 'Draft', instruction: 'Write notes', modelSettings: { model: 'basic' }, x: 0, y: 0 },
      { id: 'b', title: 'Review', instruction: 'Check draft', x: 414, y: 0 },
    ],
    edges: [{ source: 'a', target: 'b' }],
  })
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  await page.evaluate(() => {
    localStorage.setItem('graphit.taskPreferences.project', JSON.stringify([
      { text: 'draft', settings: { model: 'advanced' } },
      { text: 'other', settings: { model: 'basic' } },
    ]))
    window.runs = []
    window.messages = []
    window.graphit.run = async graph => { window.runs.push(graph.nodes.map(node => node.modelSettings?.model)) }
    window.graphit.listProviders = async () => []
    window.graphit.codexStatus = async () => ({ installed: true, signedIn: true })
    window.graphit.listModels = async () => ({
      defaults: { model: 'basic' },
      models: ['basic', 'advanced'].map(model => ({ model, displayName: model, efforts: [], serviceTiers: [], cyber: [] })),
    })
    window.graphit.onChatProgress = () => () => {}
    window.graphit.closeChat = async () => {}
    window.graphit.sendChat = async (id, project, text, settings) => {
      window.messages.push(settings?.model)
      return 'Received ' + text
    }
  })
  const button = name => page.getByRole('button', { name, exact: true })
  async function run(count) {
    await button('Run').click()
    await page.waitForFunction(count => window.runs.length === count, count)
    return page.evaluate(() => window.runs.at(-1))
  }
  assert.deepEqual(await run(1), ['basic', 'advanced'])
  await button('Draft').click()
  await button('Model settings').click()
  await button('Reset').click()
  await page.keyboard.press('Escape')
  await button('Close').click()
  assert.deepEqual(await run(2), ['advanced', 'advanced'])
  await button('Quick Chat for Example').click()
  const input = page.getByRole('textbox', { name: 'Message' })
  for (const text of ['Draft notes', 'Other tasks']) {
    await input.fill(text)
    await input.press('Enter')
    await page.getByRole('log').getByText('Received ' + text).waitFor()
  }
  assert.deepEqual(await page.evaluate(() => window.messages), ['advanced', 'advanced'])
  await button('Close chat').click()
  await page.evaluate(() => localStorage.removeItem('graphit.taskPreferences.project'))
  assert.deepEqual(await run(3), [undefined, undefined])
})
