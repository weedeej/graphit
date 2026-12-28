// After npm run build, run node tests/canvas-completion.test.mjs from the project root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

const button = (panel, name) => panel.getByRole('button', { name, exact: true })
const projects = page => page.getByRole('navigation', { name: 'Projects' })

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-completion-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }))
  const profile = join(root, 'profile')
  const project = { id: 'site', folder: join(root, 'Website') }
  mkdirSync(project.folder)
  mkdirSync(profile)
  const ages = { Home: 0, Notes: 1, Draft: 3 }
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [project], canvases: Object.keys(ages), tabs: ['Home'], activeId: 'Home',
  }))
  for (const [id, days] of Object.entries(ages)) {
    const folder = join(profile, 'canvases', id)
    mkdirSync(folder, { recursive: true })
    const nodes = [{ id: 'review', title: 'Review ' + id, instruction: 'Review pages', x: 0, y: 0 }]
    writeFileSync(join(folder, 'canvas.json'), JSON.stringify({
      id, projectId: project.id, graph: { title: id, nodes, edges: [] }, progress: [], activity: [],
      lastInteractedAt: Date.now() - days * 24 * 60 * 60_000,
    }))
  }

  return async function session(check) {
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const app = await _electron.launch({
      cwd: fileURLToPath(new URL('..', import.meta.url)), args: ['.', '--user-data-dir=' + profile], env,
    })
    try {
      assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
      const page = await app.firstWindow()
      await page.getByRole('tab', { name: 'Home' }).waitFor()
      await check(page)
    } finally {
      await app.close()
    }
  }
}

async function sidebar(page) {
  const nav = projects(page)
  if (!await nav.isVisible()) await button(page, 'Show sidebar').click()
  const completed = nav.getByRole('group', { name: 'Completed', exact: true })
  return { row: name => button(nav, name), done: name => button(completed, name) }
}

test('the canvas context menu moves a card to Completed, where it can be opened and restored', async t => {
  const session = fixture(t)
  await session(async page => {
    const { row, done } = await sidebar(page)
    await row('Notes').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Mark as done' }).click()
    await row('Notes').waitFor({ state: 'hidden' })
    await row('Completed').click()
    await done('Notes').waitFor()
    await row('Completed').click()
    assert.equal(await row('Notes').count(), 0)
    assert.ok(await row('Draft').isVisible())
  })

  await session(async page => {
    const { row, done } = await sidebar(page)
    await row('Completed').click()
    await done('Notes').click()
    await page.getByRole('tab', { name: 'Notes', selected: true }).waitFor()
    await button(page, 'Review Notes').waitFor()
    await sidebar(page)
    await done('Notes').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Mark as active' }).click()
    await done('Notes').waitFor({ state: 'hidden' })
    await row('Notes').waitFor()
  })
})

async function daysSetting(page) {
  if (await projects(page).isVisible()) await button(page, 'Hide sidebar').click()
  await button(page, 'Settings').click()
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  await button(dialog, 'Canvases').click()
  return dialog.getByRole('spinbutton', { name: 'Days of inactivity before marking canvases done' })
}

async function setDays(page, expected, value) {
  const field = await daysSetting(page)
  assert.equal(await field.inputValue(), expected)
  await field.fill(value)
  await button(page, 'Save').click()
  await field.waitFor({ state: 'hidden' })
}

test('saving inactivity days completes only older canvases and clearing the setting keeps them done', async t => {
  const session = fixture(t)
  await session(async page => {
    const { row, done } = await sidebar(page)
    await row('Draft').waitFor()
    await setDays(page, '', '2')
    await sidebar(page)
    await row('Notes').waitFor()
    await row('Draft').waitFor({ state: 'hidden' })
    await row('Completed').click()
    await done('Draft').waitFor()
  })

  await session(async page => {
    await setDays(page, '2', '')
    const { row, done } = await sidebar(page)
    await row('Completed').click()
    await done('Draft').click()
    await page.getByRole('tab', { name: 'Draft', selected: true }).waitFor()
    await button(page, 'Canvas menu').click()
    await button(page, 'Mark as active').click()
    await sidebar(page)
    await done('Draft').waitFor({ state: 'hidden' })
    await row('Draft').waitFor()
    const field = await daysSetting(page)
    assert.equal(await field.inputValue(), '')
  })
})
