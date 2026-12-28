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
      await check({ app, page, button, tab, sidebar, instructions: page.getByLabel('Instructions', { exact: true }) })
    } finally {
      await app.close()
    }
  }
  return { profile, first, second, session }
}

async function guidedProject({ app, page, button }) {
  // Only simulate the CLI probes in this disposable desktop.
  await app.evaluate(() => {
    const child = process.getBuiltinModule('node:child_process')
    const execFile = child.execFile
    child.execFile = (file, args, options, done) => {
      if (file !== process.env.GRAPHIT_CODEX) return execFile(file, args, options, done)
      done(null, args[0] === '--version' ? 'codex-cli 0.177.3' : 'Logged in', '')
    }
  })
  await button('Settings').click()
  await button('Use Codex').click()
  await button('New Project').and(page.locator(':focus')).click()
  const prompt = page.getByRole('group', { name: 'Add a canvas', exact: true })
  const add = button('Add canvas to Reports')
  await prompt.waitFor()
  await add.and(page.locator(':focus')).waitFor()
  const saved = await page.evaluate(() => window.graphit.load())
  assert.deepEqual(saved.canvases, [])
  assert.deepEqual(saved.tabs, [])
  return { prompt, add, project: saved.projects[0] }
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

test('the tour waits for a successful save and the blank canvas reopens in the chosen project', async t => {
  const { profile, second, session } = setup(t)
  let saved
  await session(async ui => {
    const { page, tab } = ui
    const { add, prompt, project } = await guidedProject(ui)
    assert.ok(project.id)
    assert.equal(project.folder, second)

    const win = await ui.app.browserWindow(page)
    await win.evaluate(win => win.setSize(...win.getMinimumSize()))
    await prompt.waitFor()

    // Block the first canvas write, then retry through the same project control.
    const blocked = join(profile, 'canvases')
    writeFileSync(blocked, '', { flag: 'wx' })
    await add.and(page.locator(':focus')).click()
    await page.getByRole('alert').waitFor()
    await prompt.waitFor()
    assert.equal(await page.getByRole('tab').count(), 0)
    assert.deepEqual(await page.evaluate(async () => (await window.graphit.load()).canvases), [])
    rmSync(blocked)
    await add.click()
    await tab('Untitled canvas', true).waitFor()
    await ui.button('Show sidebar').waitFor()
    await prompt.waitFor({ state: 'detached' })
    saved = await page.evaluate(() => window.graphit.load())
    const [canvas] = saved.canvases
    assert.equal(saved.canvases.length, 1)
    assert.ok(canvas.id)
    assert.equal(canvas.projectId, project.id)
    assert.deepEqual(saved.tabs, [canvas.id])
    assert.equal(saved.activeId, canvas.id)
    const { title, startId, nodes, edges } = canvas.graph
    assert.equal(title, '')
    assert.ok(startId)
    assert.deepEqual(nodes.map(({ id, title, instruction }) => ({ id, title, instruction })), [
      { id: startId, title: '', instruction: '' },
    ])
    assert.deepEqual(edges, [])
  })
  await session(async ({ page, tab, button, instructions }) => {
    await tab('Untitled canvas', true).waitFor()
    assert.deepEqual(await page.evaluate(() => window.graphit.load()), saved)
    await button('Start Node').click()
    assert.equal(await instructions.inputValue(), '')
  })
})

test('canceling the Add canvas prompt leaves the project empty', async t => {
  const { session } = setup(t)
  await session(async ui => {
    const { prompt, project } = await guidedProject(ui)
    await ui.page.keyboard.press('Escape')
    await prompt.waitFor({ state: 'detached' })
    assert.equal(await ui.page.getByRole('tab').count(), 0)
    assert.deepEqual(await ui.page.evaluate(() => window.graphit.load()), {
      projects: [project], canvases: [], tabs: [], activeId: '',
    })
  })
})

test('a wrong project or reused canvas ID leaves the guided tabs and selection unchanged', async t => {
  const { session } = setup(t)
  await session(async ui => {
    const { app, page, tab, button } = ui
    const { prompt, add, project } = await guidedProject(ui)
    const win = await app.browserWindow(page)
    async function openCanvas(name) {
      const canvas = await page.evaluate(id => window.graphit.newCanvas(id), project.id)
      await win.evaluate((win, args) => win.webContents.send('canvas-proposed', ...args), [canvas, project])
      await tab(name, true).waitFor()
      return canvas
    }
    const existing = await openCanvas('Untitled canvas')
    const selected = await openCanvas('Untitled canvas 2')
    const wrongProject = { ...existing, id: crypto.randomUUID(), projectId: crypto.randomUUID() }
    for (const reply of [wrongProject, existing]) {
      await win.evaluate((win, value) => win.webContents.ipc.handleOnce('new-canvas', () => ({ value })), reply)
      await add.click()
      await page.getByRole('alert').waitFor()
      await prompt.waitFor()
      await tab('Untitled canvas 2', true).waitFor()
      const { tabs, activeId } = await page.evaluate(() => window.graphit.load())
      assert.deepEqual(tabs, [existing.id, selected.id])
      assert.equal(activeId, selected.id)
      await button('Dismiss').click()
      await page.getByRole('alert').waitFor({ state: 'hidden' })
    }
  })
})

test('unrelated canvas events and a project switch cannot advance the Add canvas prompt', async t => {
  const { first, session } = setup(t)
  await session(async ui => {
    const { app, page, button, tab } = ui
    const { prompt, add, project } = await guidedProject(ui)
    const win = await app.browserWindow(page)
    // Reproduce a second client's notifications with real saved projects and canvases.
    async function externalCanvas(owner) {
      const canvas = await page.evaluate(id => window.graphit.newCanvas(id), owner.id)
      await win.evaluate((win, args) => win.webContents.send('canvas-proposed', ...args), [canvas, owner])
      await tab('Untitled canvas', true).and(page.getByTitle('Untitled canvas\n' + owner.folder)).waitFor()
      await prompt.waitFor()
      assert.equal(await add.evaluate(el => el.ariaDescribedByElements[0]?.textContent), 'Add a canvas')
      return canvas.id
    }
    const unrelated = await externalCanvas(project)

    // Hold one reply while another project opens. The save still uses the real command.
    const reply = await win.evaluateHandle(win => {
      const { promise, resolve } = Promise.withResolvers()
      win.webContents.ipc.handleOnce('new-canvas', () => promise)
      return resolve
    })
    await add.click()
    await add.and(page.locator(':disabled')).waitFor()
    const delayed = await page.evaluate(id => window.graphit.newCanvas(id), project.id)
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
    }, first)
    const opened = await page.evaluate(() => window.graphit.chooseWorkspace())
    await win.evaluate((win, result) => win.webContents.send('project-opened', result), opened)
    await button('Add canvas to Website').waitFor()
    const other = await externalCanvas(opened.project)
    await reply.evaluate((resolve, value) => resolve({ value }), delayed)
    await tab('Untitled canvas 2', true).waitFor()
    await prompt.waitFor()

    await add.click()
    await tab('Untitled canvas 3', true).waitFor()
    await prompt.waitFor({ state: 'detached' })
    const { activeId, canvases, tabs } = await page.evaluate(() => window.graphit.load())
    assert.deepEqual(tabs, [unrelated, other, delayed.id, activeId])
    assert.equal(canvases.find(c => c.id === activeId).projectId, project.id)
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
