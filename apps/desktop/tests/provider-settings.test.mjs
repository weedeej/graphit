// Run node tests/provider-settings.test.mjs against dist or GRAPHIT_TEST_DIST.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

async function settings(t, prepare) {
  const browser = process.env.CDP_URL
    ? await chromium.connectOverCDP(process.env.CDP_URL)
    : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await installCanvas(page, {
    title: 'Release',
    nodes: [{ id: 'draft', title: 'Draft', instruction: 'Draft notes.', x: 0, y: 0 }],
    edges: [],
  })
  await prepare?.(page)
  await page.goto(pathToFileURL(resolve(process.env.GRAPHIT_TEST_DIST || 'dist', 'index.html')).href)
  await page.evaluate(() => {
    window.graphit.codexStatus = async () => ({ installed: true, version: '0.177.3', signedIn: true })
    window.graphit.listProviders ??= async () => []
    window.graphit.saveProvider = async input => {
      window.savedProvider = input
      return [{ id: 'local', name: input.name, baseUrl: input.baseUrl,
        headerNames: input.headers.map(header => header.name), hasApiKey: !!input.apiKey }]
    }
  })
  const button = name => page.getByRole('button', { name, exact: true })
  await button('Settings').click()
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  const field = name => dialog.getByLabel(name, { exact: true })
  return { page, button, dialog, field }
}

test('Updates checks on demand, shows version and failures, and sends only the offered version to setup', async t => {
  const { page, button, dialog } = await settings(t)
  await page.setViewportSize({ width: 740, height: 480 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.evaluate(() => {
    const initial = { currentVersion: '1.0.0', checked: false }
    window.graphit.getUpdateStatus = async () => initial
    window.graphit.onSettingsChanged = callback => {
      window.publishUpdate = state => callback({ kind: 'updates', state: { ...initial, ...state } })
      return () => {}
    }
    window.graphit.checkForUpdates = () => new Promise((resolve, reject) => {
      window.finishCheck = result => result instanceof Error ? reject(result) : resolve({ ...initial, checked: true, ...result })
    })
    window.graphit.installUpdate = (...args) => new Promise(resolve => {
      window.requestedUpdate = args
      window.finishUpdate = () => resolve({ version: args[0], launched: false })
    })
  })
  await button('Updates').click()
  const status = dialog.getByRole('status', { name: 'Graphit version' })
  const check = button('Check for updates'), update = button('Update')
  await status.getByText('1.0.0').waitFor()
  assert.equal(await page.evaluate(() => !!window.finishCheck), false)
  assert.equal(await update.count(), 0)
  await check.click()
  await status.getByText('Checking…').waitFor()
  assert.ok(await check.isDisabled())
  await page.evaluate(() => window.finishCheck(new Error('Could not reach GitHub.')))
  await dialog.getByRole('alert').filter({ hasText: 'Could not reach GitHub.' }).waitFor()
  await check.click()
  await page.evaluate(() => window.finishCheck({}))
  await status.getByText('Up to date').waitFor()
  assert.equal(await dialog.getByRole('alert').count(), 0)
  assert.equal(await update.count(), 0)
  await check.click()
  await page.evaluate(() => window.finishCheck({ availableVersion: '1.0.1' }))
  await status.getByText('1.0.1 available').waitFor()
  await update.click()
  await status.getByText('Awaiting confirmation…').waitFor()
  assert.deepEqual(await page.evaluate(() => window.requestedUpdate), ['1.0.1'])
  assert.ok(await check.isDisabled() && await update.isDisabled())
  await page.evaluate(() => window.finishUpdate())
  await status.getByText('1.0.1 available').waitFor()
  assert.ok(await update.isEnabled())
  await page.emulateMedia({ colorScheme: 'light' })
  await page.evaluate(() => window.publishUpdate({ checked: true, availableVersion: '1.0.2', operation: 'downloading' }))
  await status.getByText('Downloading and verifying…').waitFor()
  assert.ok(await check.isDisabled() && await update.isDisabled())
  assert.ok(await status.evaluate(row => row.scrollWidth <= row.clientWidth))
  await page.evaluate(() => window.publishUpdate({ checked: true, availableVersion: '1.0.2' }))
  await status.getByText('1.0.2 available').waitFor()
  await page.evaluate(() => {
    window.graphit.installUpdate = async () => { throw new Error('Close all Quick Chats before updating.') }
  })
  await update.click()
  await dialog.getByRole('alert').filter({ hasText: 'Close all Quick Chats' }).waitFor()
  await button('Close settings').click()
})

test('MCP Server copies the URL and new key, keeps project scope and revokes a selected key', async t => {
  const { page, button, dialog, field } = await settings(t, page => page.addInitScript(() => {
    const load = window.graphit.load
    window.graphit.load = async () => {
      const library = await load()
      library.projects.push({ id: 'another', folder: 'C:\\Projects\\Another' }, { id: 'other', folder: 'C:\\Other\\Example' })
      return library
    }
    let keys = []
    window.graphit.mcpServerStatus = async () => ({ urls: ['http://192.168.1.20/mcp'], keys: structuredClone(keys) })
    window.graphit.createMcpKey = async projectIds => {
      const key = { id: 'key-' + keys.length, projectIds }
      keys.push(key)
      return { key, token: 'token-for-' + key.id }
    }
    window.graphit.revokeMcpKey = async id => { keys = keys.filter(key => key.id !== id) }
    window.graphit.copyText = async value => { window.copied = value }
  }))
  await page.setViewportSize({ width: 740, height: 480 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await button('MCP Server').click()
  await dialog.getByRole('heading', { name: 'Authorization Keys' }).waitFor()
  await button('Copy server URL').click()
  assert.equal(await page.evaluate(() => window.copied), 'http://192.168.1.20/mcp')
  const create = button('Create key')
  await create.click()
  assert.ok(await create.isDisabled())
  await field('C:\\Projects\\Example').check()
  await field('Another').check()
  await create.click()
  await button('Copy authorization key').click()
  assert.equal(await page.evaluate(() => window.copied), 'token-for-key-0')
  await button('Done').click()
  assert.equal(await field('authorization key').count(), 0)
  await dialog.getByText('C:\\Projects\\Example, Another').waitFor()

  await create.click()
  await field('All projects').check()
  assert.ok(await field('C:\\Other\\Example').isDisabled())
  await create.click()
  await button('Done').click()
  await button('Close settings').click()
  await button('Settings').click()
  await button('MCP Server').click()
  await dialog.getByText('All projects').waitFor()
  assert.equal(await field('authorization key').count(), 0)
  assert.deepEqual(await page.evaluate(async () => (await window.graphit.mcpServerStatus()).keys), [
    { id: 'key-0', projectIds: ['project', 'another'] }, { id: 'key-1', projectIds: 'all' },
  ])
  page.once('dialog', confirmation => confirmation.accept())
  await button('Revoke key key-0').click()
  await button('Revoke key key-0').waitFor({ state: 'detached' })
  await button('Providers').click()
  await button('MCP Server').click()
  await button('Revoke key key-1').waitFor()
  assert.equal(await button('Revoke key key-0').count(), 0)
})

test('MCP Server selects the text on copy failure and clears the error on retry', async t => {
  const { page, button, dialog, field } = await settings(t)
  await page.evaluate(() => {
    window.graphit.mcpServerStatus = async () => ({ urls: ['http://127.0.0.1/mcp'], keys: [] })
    window.graphit.copyText = async () => { throw new Error('Clipboard unavailable') }
  })
  await button('MCP Server').click()
  await button('Copy server URL').click()
  await dialog.getByRole('alert').filter({ hasText: 'Clipboard unavailable' }).waitFor()
  const url = field('server URL')
  assert.ok(await url.evaluate(input => input === document.activeElement &&
    input.selectionStart === 0 && input.selectionEnd === input.value.length))
  await page.evaluate(() => {
    window.graphit.copyText = async value => { window.copied = value }
  })
  await button('Copy server URL').click()
  await button('Copied').waitFor()
  assert.equal(await page.evaluate(() => window.copied), await url.inputValue())
  assert.equal(await dialog.getByRole('alert').count(), 0)
})

test('MCP Server keeps revocation available on server errors and retains a key if revocation fails', async t => {
  const { page, button, dialog } = await settings(t)
  await page.evaluate(() => {
    window.graphit.mcpServerStatus = async () => ({
      error: 'Could not start MCP server', urls: [], keys: [{ id: 'example', projectIds: 'all' }],
    })
    window.graphit.revokeMcpKey = async () => { throw new Error('Could not revoke key') }
  })
  await button('MCP Server').click()
  await dialog.getByRole('alert').filter({ hasText: 'Could not start MCP server' }).waitFor()
  assert.ok(await button('Create key').isDisabled())
  page.once('dialog', confirmation => confirmation.accept())
  await button('Revoke key example').click()
  await dialog.getByRole('alert').filter({ hasText: 'Could not revoke key' }).waitFor()
  assert.ok(await button('Revoke key example').isEnabled())
})

test('Providers shows CLI status independently of saved providers', async t => {
  const { page, button, dialog } = await settings(t)
  await dialog.getByRole('button', { name: 'Providers', exact: true }).waitFor()
  const status = dialog.getByRole('status', { name: 'Codex CLI' })
  await status.getByText('Signed in').waitFor()
  assert.match(await status.innerText(), /0\.177\.3/)
  await button('Close settings').click()
  await page.evaluate(() => { window.graphit.codexStatus = async () => ({ installed: false }) })
  await button('Settings').click()
  await status.getByText('Not installed').waitFor()
  await button('Add provider').click()
  assert.equal(await dialog.getByLabel('Model ID').count(), 0)
})

test('providers can use custom headers alone and edit them without revealing saved credentials', async t => {
  const { page, button, field } = await settings(t)
  await page.setViewportSize({ width: 740, height: 480 })
  await button('Add provider').click()
  await field('Name').fill('Local')
  await field('Base URL').fill('http://localhost/v1')
  const headers = [{ name: 'x-api-key', value: 'dummy-key' }, { name: 'x-extra', value: 'test' }]
  for (const { name, value } of headers) {
    await button('Add header').click()
    await field('Header name').last().fill(name)
    await field('Header value').last().fill(value)
  }
  await button('Save').click()
  await button('Edit Local').click()
  const saved = await page.evaluate(() => window.savedProvider)
  assert.equal(saved.apiKey, undefined)
  assert.deepEqual(saved.headers, headers)
  assert.equal(await field('Header name').first().inputValue(), 'x-api-key')
  assert.equal(await field('Header value').first().inputValue(), '')
  await button('Remove header').last().click()
  await button('Save').click()
  await button('Edit Local').click()
  const [retained] = await page.evaluate(() => window.savedProvider.headers)
  assert.equal(retained.name, 'x-api-key')
  assert.equal(retained.value, undefined)
  assert.equal(await field('Header name').count(), 1)
  await field('Header value').fill('replacement')
  await button('Save').click()
  await button('Edit Local').waitFor()
  assert.deepEqual(await page.evaluate(() => window.savedProvider.headers), [{ name: 'x-api-key', value: 'replacement' }])
})

const local = { provider: 'graphit_615d21cb-918d-4938-aee1-4a5fa7374a22', model: 'local-model' }
const advanced = { model: 'advanced', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'daybreakBlue' }
const lastCanvas = { model: 'advanced', effort: 'medium' }
const canvas = { model: 'basic' }

async function defaultModels(t, initial = {}) {
  const { page, button, dialog } = await settings(t, page => page.addInitScript(({ local, canvas, preferences }) => {
    const load = window.graphit.load
    window.graphit.load = async () => {
      const library = structuredClone(await load())
      library.projects[0].modelPreferences = structuredClone(preferences)
      library.canvases[0].graph.modelSettings = structuredClone(canvas)
      return library
    }
    window.graphit.setModelPreference = async (projectId, scope, choice) => {
      if (projectId !== 'project') throw new Error('Unknown project')
      if (choice === undefined) delete preferences[scope]
      else preferences[scope] = structuredClone(choice)
      return structuredClone(preferences)
    }
    let providers = [{
      id: local.provider, name: 'Local', baseUrl: 'http://localhost/v1', hasApiKey: true, headerNames: ['x-api-key'],
    }]
    window.graphit.listProviders = async () => providers
    window.graphit.deleteProvider = async id => {
      providers = providers.filter(provider => provider.id !== id)
      for (const [scope, choice] of Object.entries(preferences)) {
        if (choice.provider === id) delete preferences[scope]
      }
      return providers
    }
    window.graphit.listModels = async (projectId, provider) => {
      if (projectId !== 'project') throw new Error('Unknown project')
      if (provider && !providers.some(item => item.id === provider)) throw new Error('Provider unavailable.')
      return {
        defaults: provider ? {} : canvas,
        models: provider
          ? [{ model: local.model, displayName: 'Local model', efforts: [], serviceTiers: [], cyber: [] }]
          : [
              { model: 'basic', displayName: 'Basic', efforts: [], serviceTiers: [], cyber: [] },
              { model: 'advanced', displayName: 'Advanced', efforts: ['medium', 'high'], defaultEffort: 'medium',
                serviceTiers: [{ id: 'priority', name: 'Fast' }], cyber: ['standard', 'daybreakBlue'] },
            ],
      }
    }
  }, { local, canvas, preferences: { lastCanvas, ...initial } }))
  const entry = name => {
    const group = dialog.getByRole('group', { name, exact: true })
    return {
      field: name => group.getByRole('combobox', { name, exact: true }),
      reset: group.getByRole('button', { name: 'Reset' }),
    }
  }
  async function checkSaved(expected, expectedCanvas = canvas) {
    const saved = await page.evaluate(async () => {
      const { projects, canvases } = await window.graphit.load()
      return { preferences: projects[0].modelPreferences, canvas: (window.saved ?? canvases[0].graph).modelSettings }
    })
    assert.deepEqual(saved, { preferences: { lastCanvas, ...expected }, canvas: expectedCanvas })
  }
  async function reopen() {
    await button('Close settings').click()
    await button('Settings').click()
    await button('Default Models').click()
  }
  await button('Default Models').click()
  return { page, button, dialog, checkSaved, reopen, chat: entry('Quick Chat'), agent: entry('Agent-Created Nodes') }
}

test('Default Models keeps Quick Chat and Agent-Created Nodes independent across edits, Reset and reopening', async t => {
  const { chat, agent, checkSaved, reopen } = await defaultModels(t)
  const agentProvider = agent.field('Provider')
  assert.equal(await agentProvider.locator('option:checked').innerText(), 'Canvas')
  await chat.field('Model').selectOption(advanced.model)
  await chat.field('Reasoning').selectOption(advanced.effort)
  await chat.field('Speed mode').selectOption(advanced.serviceTier)
  const cyber = chat.field('Cyber access')
  await cyber.focus()
  await cyber.selectOption(advanced.cyberAccessProgram)
  await checkSaved({ quickChat: advanced })
  assert.ok(await cyber.evaluate(field => field === document.activeElement))

  await agentProvider.selectOption({ label: 'Default (Codex config)' })
  await checkSaved({ quickChat: advanced, agentNode: {} })
  await agentProvider.selectOption({ label: 'Local' })
  assert.equal(await agent.field('Model').inputValue(), '')
  await checkSaved({ quickChat: advanced, agentNode: {} })
  await agent.field('Model').selectOption(local.model)
  await checkSaved({ quickChat: advanced, agentNode: local })
  await reopen()
  assert.equal(await chat.field('Model').inputValue(), advanced.model)
  assert.equal(await chat.field('Reasoning').inputValue(), advanced.effort)
  assert.equal(await chat.field('Speed mode').inputValue(), advanced.serviceTier)
  assert.equal(await chat.field('Cyber access').inputValue(), advanced.cyberAccessProgram)
  assert.equal(await agentProvider.inputValue(), local.provider)
  assert.equal(await agent.field('Model').inputValue(), local.model)
  for (const label of ['Reasoning', 'Speed mode', 'Cyber access']) assert.equal(await agent.field(label).count(), 0)

  await chat.reset.click()
  await reopen()
  await checkSaved({ agentNode: local })
  assert.equal(await chat.field('Model').inputValue(), '')
  assert.equal(await agent.field('Model').inputValue(), local.model)
  await chat.field('Model').selectOption('basic')
  await agent.reset.click()
  await reopen()
  await checkSaved({ quickChat: { model: 'basic' } })
  assert.equal(await chat.field('Model').inputValue(), 'basic')
  assert.equal(await agentProvider.locator('option:checked').innerText(), 'Canvas')
})

test('Quick Chat sends its own default and overrides independently of canvas and agent choices', async t => {
  const { page, button, chat, agent, checkSaved } = await defaultModels(t, { quickChat: advanced })
  await button('Close settings').click()
  await page.evaluate(() => {
    window.graphit.onChatProgress = () => () => {}
    window.graphit.closeChat = async () => {}
    window.graphit.sendChat = async (id, project, message, settings) => {
      window.sent = settings
      return 'Received ' + message
    }
  })
  const launch = button('Quick Chat for Example')
  const input = page.getByRole('textbox', { name: 'Message' })
  const field = name => page.getByRole('combobox', { name, exact: true })
  async function send(message) {
    await input.fill(message)
    await input.press('Enter')
    await page.getByRole('log').getByText('Received ' + message).waitFor()
    return page.evaluate(() => window.sent)
  }

  await launch.click()
  assert.deepEqual(await send('First'), advanced)
  await button('Minimize chat').click()
  await button('Canvas model settings').click()
  await field('Model').selectOption(lastCanvas.model)
  await page.keyboard.press('Escape')
  await button('Settings').click()
  await button('Default Models').click()
  await agent.field('Provider').selectOption('')
  await agent.field('Model').selectOption('basic')
  await button('Close settings').click()
  await button('Chat for Example').click()
  assert.deepEqual(await send('Follow-up'), advanced)

  await button('Model settings').click()
  assert.equal(await field('Reasoning').inputValue(), advanced.effort)
  await field('Model').selectOption('')
  await page.keyboard.press('Escape')
  assert.deepEqual(await send('Explicit Codex default'), {})
  await button('Minimize chat').click()
  await button('Settings').click()
  await button('Default Models').click()
  await chat.field('Provider').selectOption(local.provider)
  await chat.field('Model').selectOption(local.model)
  await button('Close settings').click()
  await button('Chat for Example').click()
  assert.deepEqual(await send('Still overridden'), {})
  await button('Model settings').click()
  await button('Reset').click()
  assert.equal(await field('Provider').inputValue(), local.provider)
  await page.keyboard.press('Escape')
  assert.deepEqual(await send('Reset'), local)

  await button('Model settings').click()
  await field('Provider').selectOption('')
  await page.keyboard.press('Escape')
  assert.deepEqual(await send('Override again'), {})
  await button('Close chat').click()
  await launch.click()
  assert.deepEqual(await send('Next chat'), local)
  await checkSaved({ quickChat: local, agentNode: { model: 'basic' } }, lastCanvas)
})

test('an unavailable Quick Chat provider can be reset without changing the agent default', async t => {
  const missing = { ...local, provider: 'graphit_3f24fab1-b4e3-4c67-8184-fb25ff63d1b5' }
  const initial = { quickChat: missing, agentNode: advanced }
  const { page, dialog, chat, agent, checkSaved, reopen } = await defaultModels(t, initial)
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.setViewportSize({ width: 740, height: 480 })
  await dialog.getByRole('alert').filter({ hasText: 'Provider unavailable' }).waitFor()
  assert.equal(await chat.field('Provider').inputValue(), missing.provider)
  await checkSaved(initial)
  await chat.reset.focus()
  await page.keyboard.press('Enter')
  await reopen()
  assert.equal(await chat.field('Provider').inputValue(), '')
  assert.equal(await agent.field('Model').inputValue(), advanced.model)
  await checkSaved({ agentNode: advanced })
})

test('deleting a provider in Settings clears only the matching Default Models entry', async t => {
  const { page, button, chat, agent, checkSaved } = await defaultModels(t, { quickChat: advanced, agentNode: local })
  assert.equal(await agent.field('Model').inputValue(), local.model)
  await button('Providers').click()
  await button('Edit Local').click()
  page.once('dialog', confirmation => confirmation.accept())
  await button('Delete provider').click()
  await button('Default Models').click()
  assert.equal(await agent.field('Provider').locator('option:checked').innerText(), 'Canvas')
  assert.equal(await chat.field('Model').inputValue(), advanced.model)
  await checkSaved({ quickChat: advanced })
})
