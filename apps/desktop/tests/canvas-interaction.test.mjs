// After npm run build, run node tests/canvas-interaction.test.mjs from the project root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

test('sidebar times age in place and remember each canvas interaction across restart', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-times-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'profile')
  const project = { id: 'site', folder: join(root, 'Website') }
  mkdirSync(project.folder)
  mkdirSync(profile)
  const hour = 60 * 60_000
  const day = 24 * hour
  const canvases = ['Draft', 'Notes']
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [project], canvases, tabs: ['Draft'], activeId: 'Draft',
  }))
  for (const id of canvases) {
    const folder = join(profile, 'canvases', id)
    mkdirSync(folder, { recursive: true })
    const path = join(folder, 'canvas.json')
    const nodes = [{ id: 'review', title: 'Review', instruction: 'Review pages', x: 0, y: 0 }]
    writeFileSync(path, JSON.stringify({
      id, projectId: project.id, graph: { title: id, nodes, edges: [] }, progress: [], activity: [],
      lastInteractedAt: id === 'Draft' ? Date.now() - day - hour : undefined,
    }))
    // A canvas saved before interaction times were recorded.
    if (id === 'Notes') {
      const saved = new Date(Date.now() - 2 * day - hour)
      utimesSync(path, saved, saved)
    }
  }

  async function session(check) {
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const app = await _electron.launch({
      cwd: fileURLToPath(new URL('..', import.meta.url)), args: ['.', '--user-data-dir=' + profile], env,
    })
    try {
      assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
      const page = await app.firstWindow()
      const sidebar = page.getByRole('navigation', { name: 'Projects' })
      const row = name => sidebar.getByRole('button', { name, exact: true })
      const expectAge = async (name, age) => {
        if (!await sidebar.isVisible()) await page.getByRole('button', { name: 'Show sidebar' }).click()
        await row(name).getByText(age, { exact: true }).waitFor()
      }
      await page.getByRole('tab', { name: 'Draft' }).waitFor()
      await check({ page, row, expectAge })
    } finally {
      await app.close()
    }
  }

  await session(async ({ page, expectAge }) => {
    await expectAge('Draft', '1d')
    await page.getByRole('button', { name: 'Hide sidebar' }).click()
    await page.getByRole('button', { name: 'Review', exact: true }).click()
    await expectAge('Draft', 'now')
    await expectAge('Notes', '2d')
  })

  await session(async ({ page, row, expectAge }) => {
    await page.clock.install()
    await page.reload()
    await page.getByRole('tab', { name: 'Draft' }).waitFor()
    await expectAge('Draft', 'now')
    await expectAge('Notes', '2d')
    let elapsed = 0
    for (const [sinceInteraction, age] of [
      [60_000, '1m'], [hour, '1h'], [day + hour, '1d'], [7 * day + hour, '1w'],
      [32 * day, '1mo'], [367 * day, '1y'],
    ]) {
      await page.clock.fastForward(sinceInteraction - elapsed)
      elapsed = sinceInteraction
      await expectAge('Draft', age)
    }
    await row('Notes').click()
    await expectAge('Notes', 'now')
    await expectAge('Draft', '1y')
  })
})
