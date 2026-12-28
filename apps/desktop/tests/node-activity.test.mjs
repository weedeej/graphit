// After npm run build, run node tests/node-activity.test.mjs from the project root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

test('node activity remains visible after editing instructions and restarting Graphit', async t => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-activity-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const project = { id: 'site', folder: join(profile, 'Website') }
  mkdirSync(project.folder)
  const id = 'draft'
  const folder = join(profile, 'canvases', id)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [project], canvases: [id], tabs: [id], activeId: id,
  }))
  const node = { id: 'review', title: 'Review', instruction: 'Review pages', x: 0, y: 0 }
  const text = 'Checking the home page'
  writeFileSync(join(folder, 'canvas.json'), JSON.stringify({
    id, projectId: project.id, graph: { title: 'Draft', nodes: [node], edges: [] },
    progress: [{ nodeId: node.id, status: 'completed', output: 'Done' }],
    activity: [{ nodeId: node.id, id: 'message', kind: 'commentary', text }],
  }))

  async function session(check) {
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const app = await _electron.launch({
      cwd: fileURLToPath(new URL('..', import.meta.url)), args: ['.', '--user-data-dir=' + profile], env,
    })
    try {
      assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
      const page = await app.firstWindow()
      const entry = page.getByRole('log').getByText(text, { exact: true })
      await check(page, entry)
    } finally {
      await app.close()
    }
  }

  const edited = 'Review pages.'
  await session(async (page, entry) => {
    await page.getByRole('button', { name: 'Review', exact: true }).click()
    await entry.waitFor()
    await page.getByLabel('Instructions').fill(edited)
    assert.ok(await entry.isVisible(), 'editing instructions hid the node activity')
  })

  await session(async (page, entry) => {
    await page.getByRole('button', { name: 'Activity', exact: true }).click()
    assert.ok(await entry.isVisible(), 'saved entry missing from canvas activity')
    await page.getByRole('button', { name: 'Show Review' }).click()
    assert.equal(await page.getByLabel('Instructions').inputValue(), edited)
    assert.ok(await entry.isVisible(), 'saved entry missing from the node')
  })
})
