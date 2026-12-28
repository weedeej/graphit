// Run node tests/connection-tour.test.mjs against dist or GRAPHIT_TEST_DIST.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { _electron } from 'playwright-core'

async function desktop(t) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-connection-')))
  const env = { ...process.env, GRAPHIT_CODEX: join(profile, 'fixture-codex'), GRAPHIT_TEST_LOGIN: 'missing' }
  delete env.ELECTRON_RUN_AS_NODE
  const main = resolve(env.GRAPHIT_TEST_DIST || 'dist', 'main.cjs')
  const app = await _electron.launch({ env, args: [main, '--user-data-dir=' + profile] })
  t.after(async () => {
    await app.close()
    rmSync(profile, { recursive: true, force: true, maxRetries: 10 })
  })
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  // Keep the real CLI status parser and IPC. Only the disposable desktop's CLI probes are simulated.
  await app.evaluate(() => {
    const child = process.getBuiltinModule('node:child_process')
    const execFile = child.execFile
    child.execFile = (file, args, options, done) => {
      if (file !== process.env.GRAPHIT_CODEX) return execFile(file, args, options, done)
      const login = process.env.GRAPHIT_TEST_LOGIN
      if (login === 'missing') return done(new Error('Not installed'), '', '')
      if (args[0] === '--version') return done(null, 'codex-cli 0.177.3', '')
      if (login === 'in') return done(null, '', 'Logged in using an API key - test-private')
      done(new Error('Login failed'), '', login === 'out' ? 'Not logged in' : 'Could not read configuration')
    }
  })
  const cli = login => app.evaluate((_, login) => { process.env.GRAPHIT_TEST_LOGIN = login }, login)
  const page = await app.firstWindow()
  const button = name => page.getByRole('button', { name, exact: true })
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  const prompt = name => page.getByRole('group', { name, exact: true })
  const start = prompt('Open Settings to connect Codex or a provider')
  const folder = prompt('Choose a project folder')
  await start.waitFor()
  async function connected() {
    await folder.waitFor()
    await button('New Project').and(page.locator(':focus')).waitFor()
    assert.equal(await settings.isVisible(), false)
    assert.deepEqual(await page.evaluate(async () => (await window.graphit.load()).projects), [])
  }
  return { app, page, profile, cli, button, start, folder, settings, connected }
}

test('the tour waits for a current Codex sign-in, including after closing Settings or signing out', async t => {
  const { page, cli, button, start, settings, connected } = await desktop(t)
  await page.keyboard.press('ArrowRight')
  await start.waitFor()
  await button('Settings').click()
  await settings.getByText('npm install -g @openai/codex').waitFor()
  await button('Close settings').click()
  await start.waitFor()
  await cli('out')
  await button('Settings').click()
  await settings.getByText('codex login', { exact: true }).waitFor()
  await cli('unknown')
  await button('Check again').click()
  await settings.getByText('codex login status').waitFor()
  await cli('in')
  await button('Check again').click()
  await button('Use Codex').waitFor()
  assert.doesNotMatch(await settings.innerText(), /test-private/)
  await cli('out')
  await button('Use Codex').click()
  await settings.getByText('Signed out').waitFor()
  await button('Close settings').click()
  await start.waitFor()
  await cli('in')
  await button('Settings').click()
  await settings.getByText('Signed in').waitFor()
  await button('Use Codex').click()
  await connected()
})

test('the guided picker stays on New Project after cancellation or an unavailable folder, then shows the chosen project', async t => {
  const { app, page, profile, cli, button, folder, connected } = await desktop(t)
  const project = join(profile, 'Reports')
  await app.evaluate(({ dialog }, { profile, project }) => {
    const canceled = { canceled: true, filePaths: [profile] }
    const selected = { canceled: false, filePaths: [project] }
    const results = [canceled, selected, selected]
    dialog.showOpenDialog = async () => results.shift()
  }, { profile, project })
  const picker = button('New Project')
  const focused = picker.and(page.locator(':focus'))
  await cli('in')
  await button('Settings').click()
  await button('Use Codex').click()
  await connected()
  await focused.click()
  await connected()
  assert.equal(await page.getByRole('alert').count(), 0)

  await focused.click()
  await page.getByRole('alert').filter({ hasText: 'Project folder unavailable' }).waitFor()
  await connected()
  await button('Dismiss').click()
  await page.getByRole('alert').waitFor({ state: 'hidden' })
  await folder.waitFor()

  const win = await app.browserWindow(page)
  await win.evaluate(win => win.setSize(...win.getMinimumSize()))
  await button('Show sidebar').waitFor()
  mkdirSync(project)
  await picker.click()
  await folder.waitFor({ state: 'detached' })
  await button('Reports').waitFor()
  const add = button('Add canvas to Reports')
  await add.and(page.locator(':focus')).waitFor()
  const library = await page.evaluate(() => window.graphit.load())
  assert.deepEqual(library.projects.map(p => p.folder), [project])
  assert.deepEqual(library.canvases, [])
  assert.deepEqual(library.tabs, [])
  assert.equal(library.activeId, '')
  await add.click()
  await page.getByRole('tab', { name: 'Untitled canvas', selected: true }).waitFor()
  const { canvases } = await page.evaluate(() => window.graphit.load())
  assert.deepEqual(canvases.map(c => c.projectId), [library.projects[0].id])
})

test('a saved provider needs the CLI and a usable model list before the folder step', async t => {
  const { page, profile, cli, button, settings, connected } = await desktop(t)
  const secret = 'test-provider-key'
  let models = []
  const server = createServer((request, response) => {
    if (request.url !== '/v1/models') return response.writeHead(404).end()
    const token = request.headers.authorization
    if (token !== 'Bearer ' + secret) return response.writeHead(401).end(token)
    response.end(JSON.stringify({ data: [{ id: token }, ...models] }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  await button('Settings').click()
  await settings.getByText('Not installed').waitFor()
  await button('Add provider').click()
  await settings.getByLabel('Name', { exact: true }).fill('Local')
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  const url = settings.getByLabel('Base URL')
  await url.fill(baseUrl + '?invalid=true')
  const key = settings.getByLabel('API key', { exact: true })
  await key.fill('test-rejected')
  await button('Save').click()
  await settings.getByRole('alert').filter({ hasText: 'query parameters' }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.graphit.listProviders()), [])
  await url.fill(baseUrl)
  await button('Save').click()
  const use = button('Use Local')
  await use.waitFor()
  assert.ok(await use.isDisabled())
  await cli('in')
  await button('Check again').click()
  await button('Use Codex').waitFor()
  await use.click()
  await settings.getByRole('alert').filter({ hasText: 'HTTP 401' }).waitFor()
  assert.doesNotMatch(await settings.innerText(), /test-rejected/)
  await button('Edit Local').click()
  assert.equal(await key.inputValue(), '')
  await key.fill(secret)
  await button('Save').click()
  await cli('out')
  await use.click()
  await settings.getByRole('alert').filter({ hasText: 'no models' }).waitFor()
  assert.ok(!readFileSync(join(profile, 'providers.json'), 'utf8').includes(secret))
  assert.ok(!JSON.stringify(await page.evaluate(() => window.graphit.listProviders())).includes(secret))
  models = [{ id: 'local-model' }]
  await use.click()
  await connected()
})
