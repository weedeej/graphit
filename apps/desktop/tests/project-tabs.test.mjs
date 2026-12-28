// Run node tests/project-tabs.test.mjs against dist or GRAPHIT_TEST_DIST.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

function setup(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-tabs-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }))
  const profile = join(root, 'profile')
  const first = join(root, 'Website')
  const second = join(root, 'Reports')
  for (const folder of [profile, first, second]) mkdirSync(folder)

  async function session(check) {
    const env = { ...process.env, GRAPHIT_CODEX: join(root, 'missing-codex') }
    delete env.ELECTRON_RUN_AS_NODE
    const entry = env.GRAPHIT_TEST_DIST ? resolve(env.GRAPHIT_TEST_DIST, 'main.cjs') : '.'
    const app = await _electron.launch({
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      args: [entry, '--user-data-dir=' + profile], env,
    })
    try {
      assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
      await app.evaluate(({ dialog }, folder) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
      }, second)
      const page = await app.firstWindow()
      const button = name => page.getByRole('button', { name, exact: true })
      const tab = (name, selected) => page.getByRole('tab', { name, exact: true, selected })
      const projects = page.getByRole('navigation', { name: 'Projects' })
      const sidebar = async () => {
        if (!await projects.isVisible()) await button('Show sidebar').click()
        return projects
      }
      await button('Settings').waitFor()
      await check({ page, button, tab, sidebar, instructions: page.getByLabel('Instructions', { exact: true }) })
    } finally {
      await app.close()
    }
  }
  return { profile, first, session }
}

test('Settings opens before choosing a folder and the library stays empty after restart', async t => {
  const { session } = setup(t)
  async function settings({ page, button }, preferences = {}) {
    assert.equal(await page.getByRole('tab').count(), 0)
    assert.equal(await page.getByLabel('Canvas title', { exact: true }).count(), 0)
    assert.deepEqual(await page.evaluate(() => window.graphit.load()), {
      projects: [], canvases: [], tabs: [], activeId: '', ...preferences,
    })
    await button('Settings').click()
    await page.getByRole('status', { name: 'Codex CLI' }).waitFor()
    await button('Add provider').click()
    await page.getByRole('heading', { name: 'Add provider' }).waitFor()
    await button('Cancel').click()
    await button('Canvases').click()
    return page.getByRole('spinbutton', { name: /Days of inactivity/ })
  }

  await session(async ui => {
    const days = await settings(ui)
    await days.fill('1')
    await ui.button('Save').click()
    await ui.page.getByRole('dialog', { name: 'Settings' }).waitFor({ state: 'detached' })
  })
  await session(async ui => {
    const days = await settings(ui, { autoCompleteDays: 1 })
    assert.equal(await days.inputValue(), '1')
    await ui.button('Close settings').click()
  })
})

test('selecting a saved empty project again keeps the same project without creating a canvas', async t => {
  const { session } = setup(t)
  let saved
  await session(async ({ page, button, sidebar }) => {
    await page.keyboard.press('Escape')
    await (await sidebar()).getByRole('button', { name: 'New Project' }).click()
    await button('Add canvas to Reports').waitFor()
    saved = await page.evaluate(() => window.graphit.load())
    assert.equal(saved.projects.length, 1)
    assert.deepEqual(saved.canvases, [])
  })
  await session(async ({ page, button, sidebar }) => {
    const projects = await sidebar()
    await button('Reports').waitFor()
    await projects.getByRole('button', { name: 'New Project' }).click()
    await button('Add canvas to Reports').and(page.locator(':focus')).waitFor()
    assert.equal(await button('Reports').count(), 1)
    assert.equal(await page.getByRole('tab').count(), 0)
    assert.deepEqual(await page.evaluate(() => window.graphit.load()), saved)
  })
})

test('a new project keeps multiple canvases, open tabs and the active selection across restart', async t => {
  const { profile, first, session } = setup(t)
  writeFileSync(join(profile, 'workspace.json'), JSON.stringify({ workspace: first }))
  writeFileSync(join(profile, 'graph.json'), JSON.stringify({
    title: 'Navigation', nodes: [{ id: 'menu', title: 'Menu', instruction: 'List pages', x: 0, y: 0 }], edges: [],
  }))
  await session(async ({ page, button, tab, sidebar, instructions }) => {
    await tab('Navigation').waitFor()
    const title = page.getByLabel('Canvas title', { exact: true })
    await (await sidebar()).getByRole('button', { name: 'New Project' }).click()
    const add = button('Add canvas to Reports')
    await add.waitFor()
    assert.equal(await title.inputValue(), 'Navigation')
    const state = await page.evaluate(() => window.graphit.load())
    assert.deepEqual(state.tabs, [state.activeId])
    assert.equal(state.canvases.find(canvas => canvas.id === state.activeId).graph.title, 'Navigation')
    await add.click()
    await tab('Untitled canvas', true).waitFor()
    await title.fill('Overview')
    await button('Start Node').click()
    await instructions.fill('Summarize the report')
    await button('Add canvas').click()
    await tab('Untitled canvas', true).waitFor()
    await title.fill('Details')
    await button('Start Node').click()
    assert.equal(await instructions.inputValue(), '')
    await instructions.fill('Compare totals')
    await button('Close Overview').click()
    await tab('Overview').waitFor({ state: 'detached' })
    await tab('Details', true).waitFor()
    assert.equal(await instructions.inputValue(), 'Compare totals')
  })

  await session(async ({ page, button, tab, sidebar, instructions }) => {
    await tab('Navigation').waitFor()
    await tab('Details', true).waitFor()
    assert.equal(await tab('Overview').count(), 0)
    await button('Start Node').click()
    assert.equal(await instructions.inputValue(), 'Compare totals')
    await (await sidebar()).getByRole('button', { name: 'Overview', exact: true }).click()
    await tab('Overview', true).waitFor()
    await button('Start Node').click()
    assert.equal(await instructions.inputValue(), 'Summarize the report')
    await tab('Navigation').click()
    await button('Menu').click()
    assert.equal(await instructions.inputValue(), 'List pages')
    await (await sidebar()).getByRole('button', { name: 'New Project' }).click()
    await tab('Details', true).waitFor()
    assert.equal(await page.getByRole('tab').count(), 3)
    assert.equal(await instructions.inputValue(), 'Compare totals')
  })
})
