// After npm run build, run node tests/project-tabs.test.mjs from the project root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

test('a new project keeps multiple canvases, open tabs and the active selection across restart', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-tabs-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'profile')
  const first = join(root, 'Website')
  const second = join(root, 'Reports')
  for (const folder of [profile, first, second]) mkdirSync(folder)
  writeFileSync(join(profile, 'workspace.json'), JSON.stringify({ workspace: first }))
  writeFileSync(join(profile, 'graph.json'), JSON.stringify({
    title: 'Navigation', nodes: [{ id: 'menu', title: 'Menu', instruction: 'List pages', x: 0, y: 0 }], edges: [],
  }))

  async function session(check) {
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const app = await _electron.launch({
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      args: ['.', '--user-data-dir=' + profile], env,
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
      await tab('Navigation').waitFor()
      await check({ page, button, tab, sidebar, instructions: page.getByLabel('Instructions', { exact: true }) })
    } finally {
      await app.close()
    }
  }

  await session(async ({ page, button, tab, sidebar, instructions }) => {
    const title = page.getByLabel('Canvas title', { exact: true })
    await (await sidebar()).getByRole('button', { name: 'New Project' }).click()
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

  await session(async ({ button, tab, sidebar, instructions }) => {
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
  })
})
