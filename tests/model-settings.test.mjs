// Run node tests/model-settings.test.mjs against dist or GRAPHIT_TEST_DIST.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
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
  await page.addInitScript(catalog => {
    window.graphit.listProviders = async () => []
    window.graphit.codexStatus = async () => ({ installed: true, signedIn: true })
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
  await page.goto(pathToFileURL(resolve(process.env.GRAPHIT_TEST_DIST || 'dist', 'index.html')).href)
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
    let provider = { id: 'local', name: 'Local', baseUrl: 'http://localhost/v1', headerNames: [], hasApiKey: true }
    window.graphit.listProviders = async () => [provider]
    window.graphit.saveProvider = async ({ apiKey, headers, ...input }) => {
      provider = { ...input, headerNames: headers.map(item => item.name), hasApiKey: apiKey === undefined ? provider.hasApiKey : !!apiKey }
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
      { id: provider, name: 'Local', baseUrl: 'http://localhost/v1', headerNames: [], model: 'test-model', hasApiKey: true },
    ]
    const defaults = window.graphit.listModels
    window.graphit.listModels = async (project, id) => {
      if (!id) return defaults(project)
      const local = id === provider
      const choices = local ? ['test-model', 'override'] : id === 'configured' ? ['codex-model'] : []
      return { defaults: local ? { model: 'test-model' } : {},
        models: choices.map(model => ({ model, displayName: model })) }
    }
  }, provider)
  await button('Draft').click()
  await button('Model settings').click()
  await field('Provider').selectOption({ label: 'Local' })
  const model = field('Model')
  assert.equal(await model.inputValue(), 'test-model')
  assert.deepEqual(await saved('draft'), { provider })
  await model.selectOption('override')
  assert.deepEqual(await saved('draft'), { provider, model: 'override' })
  await field('Provider').selectOption({ label: 'Named Codex provider' })
  await page.getByLabel('Responses provider ID').fill('configured')
  await button('List models').click()
  await model.selectOption('codex-model')
  assert.deepEqual(await saved('draft'), { provider: 'configured', model: 'codex-model' })
  await button('Reset').click()
  assert.equal(await saved('draft'), undefined)
  await page.keyboard.press('Escape')
  await button('Close').click()
  await button('Quick Chat for Example').click()
  await button('Model settings').click()
  assert.equal(await field('Provider').inputValue(), '')
  await field('Provider').selectOption({ label: 'Local' })
  await model.selectOption('override')
  await page.keyboard.press('Escape')
  const input = page.getByRole('textbox', { name: 'Message' })
  await input.fill('Hello')
  await input.press('Enter')
  await page.getByRole('log').getByText('Received Hello').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), { provider, model: 'override' })
  await button('Close chat').click()
  await button('Add node').click()
  assert.deepEqual(await page.evaluate(() => window.saved.nodes.at(-1).modelSettings), { provider, model: 'override' })
  assert.equal(await saved('draft'), undefined)
})

test('a legacy provider with one model carries its selection into new chats without changing the original node', async t => {
  const { page, button, field, saved } = await editor(t)
  const provider = 'graphit_615d21cb-918d-4938-aee1-4a5fa7374a22'
  await page.evaluate(provider => {
    const model = 'legacy-model'
    window.graphit.listProviders = async () => [{ id: provider, name: 'Legacy', model }]
    const defaults = window.graphit.listModels
    window.graphit.listModels = async (project, id) => id === provider
      ? { defaults: { model }, models: [{ model, displayName: model }] }
      : defaults(project)
  }, provider)
  await button('Draft').click()
  await button('Model settings').click()
  await field('Provider').selectOption({ label: 'Legacy' })
  assert.equal(await field('Model').inputValue(), 'legacy-model')
  await page.keyboard.press('Escape')
  await button('Close').click()
  await button('Quick Chat for Example').click()
  const input = page.getByRole('textbox', { name: 'Message' })
  await input.fill('Hello')
  await input.press('Enter')
  await page.getByRole('log').getByText('Received Hello').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), { provider, model: 'legacy-model' })
  assert.deepEqual(await saved('draft'), { provider })
})

test('Quick Chat keeps settings after minimizing and reuses them in the next chat', async t => {
  const { page, button, configure } = await editor(t)
  await page.evaluate(() => localStorage.setItem('graphit.taskPreferences.project', JSON.stringify([
    { text: 'Fresh', settings: { model: 'basic', effort: 'low' } },
  ])))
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
  assert.deepEqual(await page.evaluate(() => window.sent), settings)
})

test('an open Quick Chat follows project choices without replacing drafts, history or explicit node settings', async t => {
  const { page, button, field, configure, saved } = await editor(t)
  const provider = 'graphit_615d21cb-918d-4938-aee1-4a5fa7374a22'
  await page.evaluate(provider => {
    window.graphit.listProviders = async () => [{ id: provider, name: 'Local' }]
  }, provider)
  await button('Quick Chat for Example').click()
  const input = page.getByRole('textbox', { name: 'Message' })
  const log = page.getByRole('log')
  await input.fill('First')
  await input.press('Enter')
  await log.getByText('Received First').waitFor()
  await input.fill('Follow-up')
  await button('Minimize chat').click()
  await button('Draft').click()
  await button('Model settings').click()
  await field('Provider').selectOption(provider)
  await field('Model').selectOption('advanced')
  await page.keyboard.press('Escape')
  await button('Close').click()
  await button('Chat for Example').click()
  await button('Model settings').click()
  assert.equal(await field('Provider').inputValue(), provider)
  assert.equal(await field('Model').inputValue(), 'advanced')
  await page.keyboard.press('Escape')
  assert.equal(await input.inputValue(), 'Follow-up')
  await input.press('Enter')
  await log.getByText('Received Follow-up').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), { provider, model: 'advanced' })
  await input.fill('Back')
  await button('Model settings').click()
  await field('Provider').selectOption('')
  await page.keyboard.press('Escape')
  await configure()
  assert.equal(await input.inputValue(), 'Back')
  await input.press('Enter')
  await log.getByText('Received Back').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), settings)
  assert.deepEqual(await saved('draft'), { provider, model: 'advanced' })
  assert.ok(await log.getByText('Received First').isVisible())
})

test('a failed provider switch keeps the draft for retry in the same Quick Chat', async t => {
  const { page, button, field } = await editor(t)
  const provider = 'graphit_615d21cb-918d-4938-aee1-4a5fa7374a22'
  const reason = 'Provider unavailable. Choose another provider in Model settings.'
  await page.evaluate(({ provider, reason }) => {
    window.graphit.listProviders = async () => [{ id: provider, name: 'Local' }]
    const send = window.graphit.sendChat
    window.graphit.sendChat = async (id, project, text, settings) => {
      if (settings?.provider === provider) throw new Error(reason)
      return send(id, project, text, settings)
    }
  }, { provider, reason })
  await button('Quick Chat for Example').click()
  const input = page.getByRole('textbox', { name: 'Message' })
  const log = page.getByRole('log')
  await input.fill('First')
  await input.press('Enter')
  await log.getByText('Received First').waitFor()
  const draft = 'Follow-up\nKeep the second line.'
  await input.fill(draft)
  await button('Model settings').click()
  await field('Provider').selectOption(provider)
  await field('Model').selectOption('advanced')
  await page.keyboard.press('Escape')
  await input.press('Enter')
  await log.getByText(reason).waitFor()
  assert.doesNotMatch(await log.innerText(), /Chat ended\./)
  assert.equal(await input.inputValue(), draft)
  await button('Model settings').click()
  await field('Provider').selectOption('')
  await page.keyboard.press('Escape')
  assert.equal(await input.inputValue(), draft)
  await input.press('Enter')
  await log.getByText('Received Follow-up').waitFor()
  assert.ok(await log.getByText('Received First').isVisible())
})

test('reconnecting a chat uses later project selections and respects Reset after the last send', async t => {
  const { page, button, configure } = await editor(t)
  await button('Draft').click()
  await configure()
  await page.addInitScript(() => {
    window.graphit.connect = async () => ({
      ...await window.graphit.load(),
      live: { runs: [], prompts: [], steers: [], chats: [{
        id: 'chat', projectId: 'project', settings: { provider: 'previous', model: 'old' },
        turns: [{ text: 'First', reply: 'Earlier reply', status: 'completed', activity: [] }],
      }] },
    })
  })
  async function reconnectAndSend() {
    await page.reload()
    await button('Chat for Example').click()
    await page.getByRole('log').getByText('Earlier reply').waitFor()
    const input = page.getByRole('textbox', { name: 'Message' })
    await input.fill('Follow-up')
    await input.press('Enter')
    await page.getByRole('log').getByText('Received Follow-up').waitFor()
    return page.evaluate(() => window.sent)
  }
  assert.deepEqual(await reconnectAndSend(), settings)
  await button('Model settings').click()
  await button('Reset').click()
  assert.equal(await reconnectAndSend(), undefined)
})

test('new chats inherit the last complete node selection even if another model list fails', async t => {
  const { page, button, field, configure } = await editor(t)
  await page.evaluate(() => {
    window.graphit.listProviders = async () => [
      { id: 'graphit_615d21cb-918d-4938-aee1-4a5fa7374a22', name: 'Offline' },
    ]
  })
  await button('Draft').click()
  await configure()
  await button('Model settings').click()
  await page.evaluate(() => { window.offline = true })
  await field('Provider').selectOption({ label: 'Offline' })
  await page.getByRole('alert').filter({ hasText: 'Model service offline' }).waitFor()
  assert.equal(await field('Model').count(), 0)
  await page.keyboard.press('Escape')
  await button('Close').click()
  await button('Quick Chat for Example').click()
  const input = page.getByRole('textbox', { name: 'Message' })
  await input.fill('Hello')
  await input.press('Enter')
  await page.getByRole('log').getByText('Received Hello').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), settings)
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

test('node and Quick Chat model settings omit the task preference editor, including when offline', async t => {
  const { page, button, field, configure, saved } = await editor(t)
  await page.evaluate(() => localStorage.setItem('graphit.taskPreferences.project', JSON.stringify([
    { text: 'Summarize', settings: { model: 'basic' } },
  ])))
  async function checkEditorAbsent() {
    assert.equal(await page.getByText('Project task preferences', { exact: true }).count(), 0)
    assert.equal(await page.getByLabel('Task contains').count(), 0)
    assert.equal(await field('Task model').count(), 0)
    assert.equal(await button('Add preference').count(), 0)
    assert.equal(await button('Remove Summarize from Codex config').count(), 0)
  }
  await button('Draft').click()
  await configure()
  await button('Model settings').click()
  assert.equal(await field('Model').inputValue(), settings.model)
  await checkEditorAbsent()
  assert.deepEqual(await saved('draft'), settings)
  await page.keyboard.press('Escape')
  await button('Close').click()
  await button('Quick Chat for Example').click()
  await button('Model settings').click()
  assert.equal(await field('Model').inputValue(), settings.model)
  await checkEditorAbsent()
  await page.keyboard.press('Escape')
  await page.evaluate(() => { window.offline = true })
  await button('Model settings').click()
  await page.getByRole('alert').filter({ hasText: 'Model service offline' }).waitFor()
  await checkEditorAbsent()
})

test('explicit Default and Reset both ignore old task preferences in nodes and Quick Chat', async t => {
  const { page, button, field, saved } = await editor(t)
  await page.evaluate(() => {
    localStorage.setItem('graphit.taskPreferences.project', JSON.stringify([
      { text: 'notes', settings: { model: 'advanced' } },
    ]))
    window.graphit.run = async graph => { window.dispatched = graph.nodes.map(node => node.modelSettings) }
  })
  await button('Draft').click()
  await button('Model settings').click()
  await field('Model').selectOption('advanced')
  await field('Model').selectOption('')
  assert.deepEqual(await saved('draft'), {})
  await page.keyboard.press('Escape')
  await button('Close').click()
  await button('Run').click()
  await page.waitForFunction(() => window.dispatched)
  assert.deepEqual(await page.evaluate(() => window.dispatched), [{}, undefined])

  await button('Quick Chat for Example').click()
  await button('Model settings').click()
  await field('Provider').selectOption('manual')
  await field('Provider').selectOption({ label: 'Default (Codex config)' })
  await page.keyboard.press('Escape')
  const input = page.getByRole('textbox', { name: 'Message' })
  async function send(message) {
    await input.fill(message)
    await input.press('Enter')
    await page.getByRole('log').getByText('Received ' + message).waitFor()
    return page.evaluate(() => window.sent)
  }
  assert.deepEqual(await send('Write notes'), {})
  await button('Model settings').click()
  await button('Reset').click()
  await page.keyboard.press('Escape')
  assert.equal(await send('Review notes'), undefined)
})

test('Quick Chat keeps configured reasoning when explicitly choosing the project model', async t => {
  const { page, button, field } = await editor(t)
  await page.evaluate(() => {
    const list = window.graphit.listModels
    window.graphit.listModels = async project => {
      const catalog = await list(project)
      catalog.defaults = { model: 'advanced', effort: 'ultra' }
      catalog.models.find(model => model.model === 'advanced').efforts = ['medium', 'high', 'ultra']
      return catalog
    }
  })
  await button('Quick Chat for Example').click()
  await button('Model settings').click()
  assert.equal(await field('Reasoning').getAttribute('title'), 'Default (Ultra)')
  await field('Model').selectOption('advanced')
  await page.keyboard.press('Escape')
  const input = page.getByRole('textbox', { name: 'Message' })
  await input.fill('Review notes')
  await input.press('Enter')
  await page.getByRole('log').getByText('Received Review notes').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), { model: 'advanced', effort: 'ultra' })
  await button('Model settings').click()
  assert.equal(await field('Reasoning').inputValue(), 'ultra')
})
