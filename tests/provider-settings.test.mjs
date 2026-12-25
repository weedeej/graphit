// After npm run build, run node tests/provider-settings.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

async function settings(t) {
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
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  await page.evaluate(() => {
    window.graphit.codexStatus = async () => ({ installed: true, version: '0.177.3', signedIn: true })
    window.graphit.listProviders = async () => []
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
