// Run node tests/isolated-branch.test.mjs after building. GRAPHIT_TEST_DIST can point at a separate build.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { _electron } from 'playwright-core'

const button = (panel, name) => panel.getByRole('button', { name, exact: true })
const field = (panel, name) => panel.getByRole('textbox', { name, exact: true })
const result = panel => panel.getByRole('group', { name: 'Result', exact: true })

// Commit the synthetic server so Node can run it from each checkout. Only an
// experiment writes a file, and the menu edit stays in progress until Stop.
function appServer() {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid)
  const turnId = 'turn'
  const event = (method, data) => send({ method, params: { threadId, turnId, ...data } })
  const say = (phase, text) => event('item/completed', { item: { type: 'agentMessage', id: phase, phase, text } })
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    if (method !== 'turn/start') return send({ id, result: {} })
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    let text = 'Try a shorter menu.'
    if (params.outputSchema) {
      const { currentNode } = JSON.parse(params.input[0].text)
      if (currentNode.id !== 'review') {
        require('node:fs').writeFileSync('page.txt', currentNode.instruction)
        if (currentNode.instruction === 'Shorten the menu.') return say('commentary', 'Updated the menu.')
      }
      const output = currentNode.id === 'review' ? 'Try a wider layout.' : 'Updated the layout.'
      text = JSON.stringify({ status: 'completed', output, additions: [] })
    }
    say('final_answer', text)
    event('turn/completed', { turn: { id: turnId, status: 'completed' } })
  })
}

// Set GRAPHIT_TEST_SCREENSHOTS to save optional views for visual review.
async function capture(page, name, resizeApp) {
  const directory = process.env.GRAPHIT_TEST_SCREENSHOTS
  if (!directory) return
  async function save(prefix) {
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme })
      await page.screenshot({ path: join(directory, prefix + '-' + colorScheme + '.png'), animations: 'disabled' })
    }
  }
  await save(name)
  if (resizeApp) {
    const window = await resizeApp.browserWindow(page)
    const width = await page.evaluate(() => innerWidth)
    const size = await window.evaluate(win => {
      const size = win.getSize()
      win.setSize(...win.getMinimumSize())
      return size
    })
    await page.waitForFunction(previous => innerWidth < previous, width)
    await save(name + '-compact')
    await window.evaluate((win, size) => win.setSize(...size), size)
    await page.waitForFunction(previous => innerWidth === previous, width)
  }
  await page.emulateMedia({ colorScheme: null })
}

test('node and Quick Chat branches retain their own result commits, edits and working folders across relaunch', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-branch-')))
  const repo = join(root, 'Website')
  const profile = join(root, 'profile')
  let app
  t.after(async () => {
    await app?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  })
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(GIT_|CODEX_|OPENAI_|ELECTRON_RUN_AS_NODE$)/i.test(key)))
  Object.assign(env, {
    HOME: root, XDG_CONFIG_HOME: root, GRAPHIT_CODEX: process.execPath,
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: root,
  })
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, windowsHide: true, encoding: 'utf8' }).trimEnd()
  const content = folder => readFileSync(join(folder, 'page.txt'), 'utf8')
  mkdirSync(repo)
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Developer')
  git('config', 'user.email', 'dev@example.test')
  // Graphit clears GIT_CONFIG_NOSYSTEM, so both Git processes need the same checkout rules.
  git('config', '--local', 'core.autocrlf', 'false')
  writeFileSync(join(repo, 'app-server'), '(' + appServer.toString() + ')()')
  writeFileSync(join(repo, 'page.txt'), 'Original')
  git('add', '.')
  git('commit', '-qm', 'Initial page')
  const first = git('rev-parse', 'HEAD')

  const id = 'report'
  const directory = join(profile, 'canvases', id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [{ id: 'site', folder: repo }], canvases: [id], tabs: [id], activeId: id,
  }))
  const node = { id: 'review', title: 'Review layout', instruction: 'Review the page.', x: 0, y: 0 }
  writeFileSync(join(directory, 'canvas.json'), JSON.stringify({
    id, projectId: 'site', graph: { title: 'Report', nodes: [node], edges: [] }, progress: [], activity: [],
  }))
  async function launch() {
    const main = resolve(process.env.GRAPHIT_TEST_DIST || 'dist', 'main.cjs')
    app = await _electron.launch({ args: [main, '--user-data-dir=' + profile], env })
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    return app.firstWindow()
  }
  let page = await launch()
  const workspace = () => page.getByRole('button', { name: /^Choose workspace folder, currently / }).getAttribute('title')
  const inspector = () => page.getByRole('complementary', { name: 'Node' })
  const tab = name => page.getByRole('tab', { name, exact: true })
  const completed = () => page.getByRole('button', { name: /1 \/ 1/ })
  await button(page, 'Run').click()
  await completed().click()
  await result(inspector()).getByText('Try a wider layout.').waitFor()

  // The original result predates both a newer commit and uncommitted work.
  writeFileSync(join(repo, 'page.txt'), 'Newer')
  git('commit', '-qam', 'Update page')
  const second = git('rev-parse', 'HEAD')
  writeFileSync(join(repo, 'header.css'), 'header { color: navy }')
  git('add', 'header.css')
  writeFileSync(join(repo, 'page.txt'), 'Unfinished')
  writeFileSync(join(repo, 'notes.txt'), 'Private draft')
  const status = git('status', '--porcelain')
  function originalIntact() {
    assert.equal(git('branch', '--show-current'), 'main')
    assert.equal(git('rev-parse', 'HEAD'), second)
    assert.equal(git('status', '--porcelain'), status)
    assert.equal(git('show', ':header.css'), 'header { color: navy }')
    assert.equal(content(repo), 'Unfinished')
    assert.equal(readFileSync(join(repo, 'notes.txt'), 'utf8'), 'Private draft')
  }

  async function branch(panel, name, instruction, revision) {
    const action = 'Try an isolated branch'
    const open = button(result(panel), action)
    const dialog = page.getByRole('dialog', { name: action })
    const before = git('worktree', 'list', '--porcelain')
    await open.scrollIntoViewIfNeeded()
    await capture(page, name + '-result')
    async function fill() {
      await open.click()
      await dialog.getByText(revision).waitFor()
      await field(dialog, 'New branch').fill(name)
      await field(dialog, 'Alternative instructions').fill(instruction)
    }
    await fill()
    assert.ok(await dialog.getByText('Result commit', { exact: true }).isVisible())
    for (const [group, file] of [['Staged', 'header.css'], ['Unstaged', 'page.txt'], ['Untracked', 'notes.txt']]) {
      await dialog.getByRole('group', { name: group, exact: true }).getByText(file).waitFor()
    }
    await capture(page, name + '-dialog', revision === first && app)
    await button(dialog, 'Cancel').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(git('worktree', 'list', '--porcelain'), before)
    assert.equal(git('branch', '--list', name), '')
    assert.equal(await tab(name).count(), 0)
    originalIntact()

    await fill()
    await button(dialog, 'Create branch').click()
    await page.getByRole('tab', { name, selected: true }).getByText('Pending').waitFor()
    await button(page, 'Accept canvas').waitFor()
    assert.ok(!await button(page, 'Run').isVisible())
    const folder = await workspace()
    assert.notEqual(folder, repo)
    assert.equal(git('-C', folder, 'branch', '--show-current'), name)
    assert.equal(git('-C', folder, 'rev-parse', 'HEAD'), revision)
    assert.equal(git('-C', folder, 'status', '--porcelain'), '')
    assert.equal(git('rev-parse', name), revision)
    originalIntact()
    return folder
  }

  const layout = await branch(inspector(), 'wide-layout', 'Widen the page.', first)
  assert.equal(content(layout), 'Original')
  await tab('Report').click()
  const name = 'Quick Chat for Website'
  if (!await button(page, name).isVisible()) await button(page, 'Show sidebar').click()
  await button(page, name).click()
  const chat = page.getByRole('region', { name })
  const message = field(chat, 'Message')
  await message.fill('What about navigation?')
  await message.press('Enter')
  await result(chat).getByText('Try a shorter menu.').waitFor()
  const menu = await branch(chat, 'short-menu', 'Shorten the menu.', second)
  assert.notEqual(menu, layout)
  assert.equal(content(menu), 'Newer')
  await capture(page, 'pending')

  await app.close()
  page = await launch()
  await page.getByRole('tab', { name: 'short-menu', selected: true }).waitFor()
  assert.equal(await workspace(), menu)
  await page.getByRole('article').click()
  assert.equal(await field(inspector(), 'Instructions').inputValue(), 'Shorten the menu.')
  assert.equal(await inspector().getByRole('blockquote').textContent(), 'Try a shorter menu.')
  await button(page, 'Accept canvas').click()
  await button(page, 'Run').click()
  await page.getByRole('log').getByText('Updated the menu.').waitFor()
  await button(page, 'Stop').click()
  await button(page, 'Resume').waitFor()
  assert.equal(content(menu), 'Shorten the menu.')
  assert.equal(content(layout), 'Original')

  await tab('wide-layout').click()
  await button(page, 'Accept canvas').waitFor()
  assert.equal(await workspace(), layout)
  await button(page, 'Accept canvas').click()
  await button(page, 'Run').click()
  await completed().click()
  await result(inspector()).getByText('Updated the layout.').waitFor()
  assert.equal(content(layout), 'Widen the page.')
  assert.equal(content(menu), 'Shorten the menu.')
  originalIntact()
})
