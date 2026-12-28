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
    {
      model: 'astra', displayName: 'Astra', efforts: ['medium', 'high', 'ultra'], defaultEffort: 'medium',
      serviceTiers: [{ id: 'priority', name: 'Fast' }], cyber: ['standard', 'daybreakBlue'],
    },
    { model: 'plain', displayName: 'Plain', efforts: [], serviceTiers: [], cyber: [] },
  ],
}
const settings = { model: 'advanced', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'daybreakBlue' }
const astra = { ...settings, model: 'astra', effort: 'ultra' }
const provider = 'graphit_615d21cb-918d-4938-aee1-4a5fa7374a22'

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
    const listeners = new Set()
    window.graphit.onSettingsChanged = callback => {
      listeners.add(callback)
      return () => listeners.delete(callback)
    }
    window.publishSettings = change => { for (const listener of listeners) listener(change) }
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
  async function configure(choice = settings) {
    await button('Model settings').click()
    await field('Model').selectOption(choice.model)
    await field('Reasoning').selectOption(choice.effort)
    await field('Speed mode').selectOption(choice.serviceTier)
    await field('Cyber access').selectOption(choice.cyberAccessProgram)
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden' })
  }
  return { page, button, field, configure, saved }
}

test('external canvas and node settings update the inspector and keep separate Undo and Redo steps', async t => {
  const { page, button, field, saved } = await editor(t)
  await button('Draft').click()
  await button('Model settings').click()
  const target = { projectId: 'project', canvasId: 'canvas' }
  await page.evaluate(change => window.publishSettings(change), { kind: 'model', target, settings })
  await field('Model').getByRole('option', { name: 'Advanced', selected: true }).waitFor({ state: 'attached' })
  assert.equal(await field('Reasoning').inputValue(), settings.effort)
  await page.evaluate(change => window.publishSettings(change),
    { kind: 'model', target: { ...target, nodeId: 'draft' }, settings: astra })
  await field('Model').getByRole('option', { name: 'Astra', selected: true }).waitFor({ state: 'attached' })
  assert.equal(await field('Reasoning').inputValue(), astra.effort)
  assert.equal(await page.evaluate(() => window.saved), undefined)
  await page.keyboard.press('Escape')
  await button('Undo').click()
  assert.equal(await saved('draft'), undefined)
  assert.deepEqual(await page.evaluate(() => window.saved.modelSettings), settings)
  await button('Undo').click()
  assert.equal(await page.evaluate(() => window.saved.modelSettings), undefined)
  await button('Redo').click()
  await button('Redo').click()
  assert.deepEqual(await saved('draft'), astra)
  assert.deepEqual(await page.evaluate(() => window.saved.modelSettings), settings)
})

test('external Quick Chat settings survive stale local storage and do not echo back as desktop choices', async t => {
  const { page, button, field, configure } = await editor(t)
  const target = { projectId: 'project', chatId: 'chat' }
  await page.addInitScript(({ target, astra }) => {
    window.graphit.connect = async () => {
      const session = await window.graphit.load()
      session.projects[0].modelPreferences = { quickChat: astra }
      localStorage.setItem('graphit.chatSettings.project', JSON.stringify({ chatId: target.chatId, settings: astra }))
      session.live = { runs: [], prompts: [], steers: [], chats: [
        { id: target.chatId, projectId: target.projectId, turns: [], settings: undefined },
      ] }
      return session
    }
    window.graphit.setChatModelSettings = async (chatId, projectId, settings) => {
      window.selection = { chatId, projectId, settings }
    }
  }, { target, astra })
  await page.reload()
  await button('Chat for Example').click()
  await button('Model settings').click()
  assert.equal(await field('Model').inputValue(), '')
  await page.keyboard.press('Escape')
  await configure()
  assert.deepEqual(await page.evaluate(() => window.selection), { ...target, settings })
  const input = page.getByRole('textbox', { name: 'Message' })
  await input.fill('First')
  await page.evaluate(change => window.publishSettings(change), { kind: 'model', target, settings: astra })
  await button('Model settings').click()
  await t.waitFor(async () => assert.equal(await field('Model').inputValue(), astra.model))
  assert.deepEqual(await page.evaluate(() => window.selection), { ...target, settings })
  await page.keyboard.press('Escape')
  await input.press('Enter')
  await page.getByRole('log').getByText('Received First').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), astra)
  await page.evaluate(() => window.publishSettings({ kind: 'preference', projectId: 'project', scope: 'quickChat' }))
  await button('Model settings').click()
  await button('Reset').click()
  assert.deepEqual(await page.evaluate(() => window.selection), { ...target, settings: undefined })
})

test('external provider, project default and inactivity changes reach open Settings', async t => {
  const { page, button } = await editor(t)
  await button('Settings').click()
  await button('Add provider').waitFor()
  await page.evaluate(provider => window.publishSettings({
    kind: 'providers', providers: [{ id: provider, name: 'Local', headerNames: [], hasApiKey: true }],
  }), provider)
  await button('Edit Local').waitFor()
  await button('Default Models').click()
  const picker = page.getByRole('group', { name: 'Quick Chat' }).getByRole('combobox', { name: 'Provider' })
  await page.evaluate(provider => window.publishSettings({
    kind: 'preference', projectId: 'project', scope: 'quickChat', settings: { provider, model: 'advanced' },
  }), provider)
  await picker.getByRole('option', { name: 'Local', selected: true }).waitFor({ state: 'attached' })
  await page.evaluate(removed => window.publishSettings({ kind: 'providers', providers: [], removed }), provider)
  await picker.getByRole('option', { name: 'Local' }).waitFor({ state: 'detached' })
  await t.waitFor(async () => assert.equal(await picker.inputValue(), ''))
  await button('Canvases').click()
  const days = page.getByRole('spinbutton')
  await page.evaluate(() => window.publishSettings({ kind: 'autoComplete', days: 7 }))
  await t.waitFor(async () => assert.equal(await days.inputValue(), '7'))
  await page.evaluate(() => window.publishSettings({ kind: 'autoComplete' }))
  await t.waitFor(async () => assert.equal(await days.inputValue(), ''))
})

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
        models: choices.map(model => ({ model, displayName: model, efforts: [], serviceTiers: [], cyber: [] })) }
    }
  }, provider)
  await button('Draft').click()
  await button('Model settings').click()
  await field('Provider').selectOption({ label: 'Local' })
  const model = field('Model')
  assert.equal(await model.inputValue(), 'test-model')
  assert.deepEqual(await saved('draft'), { provider, model: 'test-model' })
  for (const name of ['Reasoning', 'Speed mode', 'Cyber access']) assert.equal(await field(name).count(), 0)
  await model.selectOption('override')
  assert.deepEqual(await saved('draft'), { provider, model: 'override' })
  await field('Provider').selectOption({ label: 'Named Codex provider' })
  await page.getByLabel('Responses provider ID').fill('configured')
  await button('List models').click()
  assert.equal(await model.inputValue(), '')
  assert.deepEqual(await saved('draft'), { provider, model: 'override' })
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
  assert.equal(await page.evaluate(() => window.saved.nodes.at(-1).modelSettings), undefined)
  assert.equal(await saved('draft'), undefined)
})

test('a legacy provider commits its default on the node only after a fresh catalog confirms it', async t => {
  const { page, button, field, configure, saved } = await editor(t)
  await page.evaluate(provider => {
    const model = 'legacy-model'
    window.graphit.listProviders = async () => [{ id: provider, name: 'Legacy', model }]
    const defaults = window.graphit.listModels
    window.graphit.listModels = (project, id) => id === provider
      ? new Promise(resolve => {
          window.confirmModel = () => resolve({
            defaults: { model }, models: [{ model, displayName: model, efforts: [], serviceTiers: [], cyber: [] }],
          })
        })
      : defaults(project)
  }, provider)
  await button('Draft').click()
  await configure()
  await button('Model settings').click()
  await field('Provider').selectOption({ label: 'Legacy' })
  await page.waitForFunction(() => !!window.confirmModel)
  assert.deepEqual(await saved('draft'), settings)
  await page.evaluate(() => window.confirmModel())
  assert.equal(await field('Model').inputValue(), 'legacy-model')
  assert.deepEqual(await saved('draft'), { provider, model: 'legacy-model' })
  await page.keyboard.press('Escape')
  await button('Close').click()
  await button('Quick Chat for Example').click()
  const input = page.getByRole('textbox', { name: 'Message' })
  await input.fill('Hello')
  await input.press('Enter')
  await page.getByRole('log').getByText('Received Hello').waitFor()
  assert.equal(await page.evaluate(() => window.sent), undefined)
  assert.deepEqual(await saved('draft'), { provider, model: 'legacy-model' })
})

test('Quick Chat keeps its selection after minimizing and leaves the next chat independent', async t => {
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
  assert.equal(await page.evaluate(() => window.sent), undefined)
})

test('an open Quick Chat keeps its own settings, draft and history while a node changes', async t => {
  const { page, button, field, configure, saved } = await editor(t)
  await page.evaluate(provider => {
    window.graphit.listProviders = async () => [{ id: provider, name: 'Local' }]
  }, provider)
  await button('Quick Chat for Example').click()
  await configure(astra)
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
  assert.equal(await field('Provider').inputValue(), '')
  assert.equal(await field('Model').inputValue(), astra.model)
  await page.keyboard.press('Escape')
  assert.equal(await input.inputValue(), 'Follow-up')
  await input.press('Enter')
  await log.getByText('Received Follow-up').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), astra)
  await input.fill('Back')
  await configure()
  assert.equal(await input.inputValue(), 'Back')
  await input.press('Enter')
  await log.getByText('Received Back').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), settings)
  assert.deepEqual(await saved('draft'), { provider, model: 'advanced', effort: 'medium' })
  assert.ok(await log.getByText('Received First').isVisible())
})

test('a failed provider switch keeps the draft for retry in the same Quick Chat', async t => {
  const { page, button, field } = await editor(t)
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

test('a failed Quick Chat reconnects with its draft and keeps Codex config until Reset', async t => {
  const { page, button, field } = await editor(t)
  const draft = '  Retry this\n  Keep the indentation.  '
  await page.addInitScript(({ draft, astra }) => {
    window.graphit.connect = async () => {
      const session = await window.graphit.load()
      session.projects[0].modelPreferences = { quickChat: astra }
      session.live = { runs: [], prompts: [], steers: [], chats: [{
        id: 'chat', projectId: 'project', submitted: { draft: { text: draft, mentions: [] } },
        turns: [{ text: draft.trim(), reply: 'Send failed', status: 'error', activity: [] }],
      }] }
      return session
    }
    window.graphit.sendChat = async (id, project, text, settings) => {
      window.retry = { id, text, settings }
      return 'Retry succeeded'
    }
  }, { draft, astra })
  await page.reload()
  await button('Chat for Example').click()
  const input = page.getByRole('textbox', { name: 'Message' })
  assert.equal(await input.inputValue(), draft)
  await button('Model settings').click()
  assert.equal(await field('Model').inputValue(), '')
  await button('Reset').click()
  assert.equal(await field('Model').inputValue(), astra.model)
  await page.keyboard.press('Escape')
  assert.equal(await input.inputValue(), draft)
  await input.press('Enter')
  await page.getByRole('log').getByText('Retry succeeded').waitFor()
  assert.deepEqual(await page.evaluate(() => window.retry), { id: 'chat', text: draft, settings: astra })
})

test('a reconnect respects the chat’s own changes and Reset after the last send, ignoring node choices', async t => {
  const { page, button, field, configure } = await editor(t)
  await button('Draft').click()
  await configure(astra)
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
  assert.deepEqual(await reconnectAndSend(), { provider: 'previous', model: 'old' })
  await button('Model settings').click()
  await field('Provider').selectOption('')
  await page.keyboard.press('Escape')
  await configure()
  assert.deepEqual(await reconnectAndSend(), settings)
  await button('Model settings').click()
  await button('Reset').click()
  assert.equal(await reconnectAndSend(), undefined)
})

test('failed, empty and unconfirmed provider catalogs preserve the last complete node selection', async t => {
  const { page, button, field, configure, saved } = await editor(t)
  await page.evaluate(provider => {
    window.graphit.listProviders = async () => [{ id: provider, name: 'Offline', model: 'missing' }]
  }, provider)
  await button('Draft').click()
  await configure()
  await button('Model settings').click()
  await page.evaluate(() => { window.offline = true })
  await field('Provider').selectOption({ label: 'Offline' })
  await page.getByRole('alert').filter({ hasText: 'Model service offline' }).waitFor()
  assert.equal(await field('Model').count(), 0)
  assert.deepEqual(await saved('draft'), settings)
  await page.evaluate(() => {
    window.graphit.listModels = async () => ({ defaults: { model: 'missing' }, models: [] })
  })
  await button('Retry').click()
  await page.getByRole('alert').filter({ hasText: 'No models available' }).waitFor()
  assert.deepEqual(await saved('draft'), settings)
  await page.evaluate(() => {
    window.graphit.listModels = async () => ({
      defaults: { model: 'missing' },
      models: [{ model: 'other', displayName: 'Other', efforts: [], serviceTiers: [], cyber: [] }],
    })
  })
  await button('Retry').click()
  assert.equal(await field('Model').inputValue(), '')
  assert.deepEqual(await saved('draft'), settings)
  await page.keyboard.press('Escape')
  await button('Close').click()
  await button('Quick Chat for Example').click()
  const input = page.getByRole('textbox', { name: 'Message' })
  await input.fill('Hello')
  await input.press('Enter')
  await page.getByRole('log').getByText('Received Hello').waitFor()
  assert.equal(await page.evaluate(() => window.sent), undefined)
})

test('a stale provider response cannot replace the complete selection in Quick Chat', async t => {
  const { page, button, field, configure } = await editor(t)
  await page.evaluate(provider => {
    window.graphit.listProviders = async () => [{ id: provider, name: 'Slow', model: 'basic' }]
    const list = window.graphit.listModels
    window.graphit.listModels = async (project, id) => {
      if (id === provider) await new Promise(resolve => { window.finishLookup = resolve })
      return list(project)
    }
  }, provider)
  await button('Quick Chat for Example').click()
  await configure(astra)
  await button('Model settings').click()
  await field('Provider').selectOption(provider)
  await page.waitForFunction(() => !!window.finishLookup)
  await field('Provider').selectOption('manual')
  await page.getByLabel('Responses provider ID').fill('other')
  await button('List models').click()
  assert.equal(await field('Model').inputValue(), '')
  await page.evaluate(() => window.finishLookup())
  await page.keyboard.press('Escape')
  const input = page.getByRole('textbox', { name: 'Message' })
  await input.fill('Hello')
  await input.press('Enter')
  await page.getByRole('log').getByText('Received Hello').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), astra)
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

  await field('Model').selectOption('plain')
  assert.equal(await field('Reasoning').isDisabled(), true)
  assert.equal(await field('Reasoning').locator('option:checked').innerText(), 'Default')
  assert.equal(await field('Reasoning').getAttribute('title'), 'Default')
  assert.deepEqual(await saved('draft'), { model: 'plain' })
})

test('switching back to Astra restores Ultra, speed and cyber access after reopening and reloading', async t => {
  const { page, button, field, configure, saved } = await editor(t)
  await button('Draft').click()
  await configure(astra)
  assert.deepEqual(await saved('draft'), astra)
  await button('Model settings').click()
  await field('Model').selectOption('basic')
  assert.deepEqual(await saved('draft'), { model: 'basic', effort: 'low' })
  await page.keyboard.press('Escape')
  await button('Close').click()

  // Reload the saved graph just as the desktop host would.
  await page.addInitScript(graph => {
    const load = window.graphit.load
    window.graphit.load = async () => {
      const library = await load()
      library.canvases[0].graph = graph
      return library
    }
  }, await page.evaluate(() => window.saved))
  await page.reload()
  await button('Draft').click()
  await button('Model settings').click()
  assert.equal(await field('Model').inputValue(), 'basic')
  assert.equal(await field('Reasoning').inputValue(), 'low')
  await field('Model').selectOption('astra')
  assert.equal(await field('Reasoning').inputValue(), 'ultra')
  assert.equal(await field('Speed mode').inputValue(), 'priority')
  assert.equal(await field('Cyber access').inputValue(), 'daybreakBlue')
  assert.deepEqual(await saved('draft'), astra)
})

test('Quick Chat remembers distinct Astra options for the default and named Codex providers', async t => {
  const { page, button, field, configure } = await editor(t)
  await button('Quick Chat for Example').click()
  await configure(astra)
  async function selectNamedAstra() {
    await field('Provider').selectOption('manual')
    await page.getByLabel('Responses provider ID').fill('configured')
    await button('List models').click()
    await field('Model').selectOption('astra')
  }
  await button('Model settings').click()
  await selectNamedAstra()
  assert.equal(await field('Reasoning').inputValue(), 'medium')
  assert.equal(await field('Speed mode').inputValue(), '')
  assert.equal(await field('Cyber access').inputValue(), '')
  await field('Reasoning').selectOption('high')
  await field('Speed mode').selectOption('default')
  await field('Cyber access').selectOption('standard')
  await field('Provider').selectOption('')
  await field('Model').selectOption('astra')
  await page.keyboard.press('Escape')
  const input = page.getByRole('textbox', { name: 'Message' })
  await input.fill('Default')
  await input.press('Enter')
  await page.getByRole('log').getByText('Received Default').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), astra)
  await button('Model settings').click()
  await selectNamedAstra()
  assert.equal(await field('Reasoning').inputValue(), 'high')
  assert.equal(await field('Speed mode').inputValue(), 'default')
  assert.equal(await field('Cyber access').inputValue(), 'standard')
  await page.keyboard.press('Escape')
  await input.fill('Named')
  await input.press('Enter')
  await page.getByRole('log').getByText('Received Named').waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), {
    provider: 'configured', model: 'astra', effort: 'high', serviceTier: 'default', cyberAccessProgram: 'standard',
  })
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
  assert.equal(await field('Model').inputValue(), '')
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
