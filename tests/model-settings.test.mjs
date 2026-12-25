// After npm run build, run node tests/model-settings.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

const catalog = {
  defaults: { model: 'basic', effort: 'low' },
  models: [
    {
      model: 'basic', displayName: 'Basic', efforts: ['low'], defaultEffort: 'low',
      serviceTiers: [], cyber: ['standard'],
    },
    {
      model: 'advanced', displayName: 'Advanced', efforts: ['medium', 'high'], defaultEffort: 'medium',
      serviceTiers: [{ id: 'priority', name: 'Fast' }], cyber: ['standard', 'daybreakBlue'],
    },
  ],
}
const settings = { model: 'advanced', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'daybreakBlue' }

async function editor(t) {
  const browser = process.env.CDP_URL
    ? await chromium.connectOverCDP(process.env.CDP_URL)
    : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await installCanvas(page, {
    title: 'Release',
    nodes: [
      { id: 'draft', title: 'Draft', instruction: 'Draft notes.', x: 0, y: 0 },
      { id: 'review', title: 'Review', instruction: 'Check notes.', x: 414, y: 0 },
    ],
    edges: [{ source: 'draft', target: 'review' }],
  })
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  await page.evaluate(catalog => {
    window.graphit.listProviders = async () => []
    window.graphit.listModels = async projectId => {
      if (projectId !== 'project') throw new Error('Unknown project')
      if (window.offline) throw new Error('Model service offline')
      return catalog
    }
    window.graphit.onChatProgress = () => () => {}
    window.graphit.closeChat = async () => {}
    window.graphit.sendChat = async (chatId, projectId, message, settings) => {
      window.sent = settings
      return 'Received ' + message
    }
  }, catalog)
  const button = name => page.getByRole('button', { name, exact: true })
  const popover = page.getByRole('dialog', { name: 'Model settings' })
  const field = name => popover.getByRole('combobox', { name, exact: true })
  const saved = id => page.evaluate(id => window.saved.nodes.find(node => node.id === id).modelSettings, id)
  async function configure() {
    await button('Model settings').click()
    await field('Model').selectOption(settings.model)
    await field('Reasoning').selectOption(settings.effort)
    await field('Speed mode').selectOption(settings.serviceTier)
    await field('Cyber access').selectOption(settings.cyberAccessProgram)
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden' })
  }
  return { page, button, field, configure, saved }
}

test('provider edits keep keys private, support clearing a key and confirm deletion', async t => {
  const { page, button } = await editor(t)
  await page.evaluate(() => {
    let provider = { id: 'local', name: 'Local', baseUrl: 'http://localhost/v1', model: 'test-model', hasApiKey: true }
    window.graphit.listProviders = async () => [provider]
    window.graphit.saveProvider = async ({ apiKey, ...input }) => {
      provider = { ...input, hasApiKey: apiKey === undefined ? provider.hasApiKey : !!apiKey }
      return [provider]
    }
    window.graphit.deleteProvider = async id => id === provider.id ? [] : [provider]
  })
  await button('Settings').click()
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  await button('Edit Local').click()
  const key = dialog.getByLabel('API key', { exact: true })
  assert.equal(await key.inputValue(), '')
  await dialog.getByLabel('Name').fill('Renamed')
  await button('Save').click()
  await button('Edit Renamed').click()
  const clear = dialog.getByLabel('Clear saved API key')
  await clear.check()
  assert.equal(await key.isDisabled(), true)
  await button('Save').click()
  await button('Edit Renamed').click()
  assert.equal(await clear.count(), 0)
  page.once('dialog', confirmation => confirmation.dismiss())
  await button('Delete provider').click()
  page.once('dialog', confirmation => confirmation.accept())
  await button('Delete provider').click()
  await button('Add provider').waitFor()
  assert.equal(await button('Edit Renamed').count(), 0)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
})

test('saved providers work in nodes and Quick Chat alongside named Codex providers', async t => {
  const { page, button, field, saved } = await editor(t)
  const provider = 'graphit_615d21cb-918d-4938-aee1-4a5fa7374a22'
  await page.evaluate(provider => {
    window.graphit.listProviders = async () => [
      { id: provider, name: 'Local', baseUrl: 'http://localhost/v1', model: 'test-model', hasApiKey: true },
    ]
  }, provider)
  await button('Draft').click()
  await button('Model settings').click()
  await field('Provider').selectOption({ label: 'Local' })
  const model = page.getByLabel('Model ID', { exact: true })
  assert.equal(await model.getAttribute('placeholder'), 'test-model')
  assert.deepEqual(await saved('draft'), { provider })
  await model.fill('override')
  assert.deepEqual(await saved('draft'), { provider, model: 'override' })
  await field('Provider').selectOption({ label: 'Named Codex provider' })
  await page.getByLabel('Responses provider ID').fill('configured')
  await model.fill('codex-model')
  assert.deepEqual(await saved('draft'), { provider: 'configured', model: 'codex-model' })
  await button('Reset').click()
  assert.equal(await saved('draft'), undefined)
  await page.keyboard.press('Escape')
  await button('Close').click()
  await button('Quick Chat for Example').click()
  await button('Model settings').click()
  await field('Provider').selectOption({ label: 'Local' })
  await page.keyboard.press('Escape')
  const input = page.getByRole('textbox', { name: 'Message' })
  await input.fill('Hello')
  await input.press('Enter')
  await page.getByRole('log').getByText('Received Hello').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), { provider })
})

test('Quick Chat sends its model settings after minimizing and forgets them on close', async t => {
  const { page, button, configure } = await editor(t)
  const launch = button('Quick Chat for Example')
  await launch.click()
  const input = page.getByRole('textbox', { name: 'Message' })
  await input.fill('Hello')
  await configure()
  await button('Minimize chat').click()
  await button('Chat for Example').click()
  await input.press('Enter')
  await page.getByRole('log').getByText('Received Hello').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), settings)

  await button('Close chat').click()
  await launch.click()
  await input.fill('Fresh')
  await input.press('Enter')
  await page.getByRole('log').getByText('Received Fresh').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent ?? {}), {})
})

test('nodes save independent model settings and drop unsupported choices when switching models', async t => {
  const { button, field, configure, saved } = await editor(t)
  await button('Draft').click()
  await configure()
  assert.deepEqual(await saved('draft'), settings)
  assert.equal(await saved('review'), undefined)
  await button('Close').click()

  await button('Review').click()
  await button('Model settings').click()
  await field('Model').selectOption('advanced')
  await field('Speed mode').selectOption('default')
  assert.equal((await saved('review')).serviceTier, 'default')
  assert.deepEqual(await saved('draft'), settings)
  await button('Close').click()

  await button('Draft').click()
  await button('Model settings').click()
  assert.equal(await field('Reasoning').inputValue(), settings.effort)
  assert.equal(await field('Speed mode').inputValue(), settings.serviceTier)
  assert.equal(await field('Cyber access').inputValue(), settings.cyberAccessProgram)
  await field('Model').selectOption('basic')
  const updated = await saved('draft')
  assert.equal(updated.model, 'basic')
  assert.equal(updated.effort, 'low')
  assert.notEqual(updated.serviceTier, 'priority')
  assert.notEqual(updated.cyberAccessProgram, 'daybreakBlue')
  assert.equal((await saved('review')).serviceTier, 'default')
})

test('model discovery can be retried without losing overrides, then Reset clears them', async t => {
  const { page, button, field, configure, saved } = await editor(t)
  await button('Draft').click()
  await configure()
  await page.evaluate(() => { window.offline = true })
  await button('Model settings').click()
  await page.getByRole('alert').filter({ hasText: 'Model service offline' }).waitFor()
  await page.evaluate(() => { window.offline = false })
  await button('Retry').click()
  assert.equal(await field('Model').inputValue(), settings.model)
  assert.deepEqual(await saved('draft'), settings)
  await button('Reset').click()
  assert.equal(await saved('draft'), undefined)
})
