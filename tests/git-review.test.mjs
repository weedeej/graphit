// After building, run node tests/git-review.test.mjs [path/to/main.cjs].
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { _electron } from 'playwright-core'

// Report only the edits made by this turn, even when the developer has touched the same file.
function appServer() {
  const { readFileSync, writeFileSync } = require('node:fs')
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid)
  const turnId = 'edit'
  const event = (method, data) => send({ method, params: { threadId, turnId, ...data } })
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    if (method !== 'turn/start') return send({ id, result: {} })
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    const path = params.outputSchema ? 'navigation.md' : 'footer.md'
    const diff = params.outputSchema
      ? '@@ -1,4 +1,4 @@\n-Home\n+Overview\n Products\n-Help\n+Contact\n Blog\n'
      : '@@ -1 +1 @@\n-About us\n+Our story\n'
    const original = readFileSync(path, 'utf8')
    writeFileSync(path, params.outputSchema
      ? original.replace('Home', 'Overview').replace('Help', 'Contact')
      : original.replace('About us', 'Our story'))
    const changes = [{ path, kind: { type: 'update' }, diff }]
    event('item/completed', { item: { id: 'patch', type: 'fileChange', status: 'completed', changes } })
    const output = 'Updated ' + path
    const text = params.outputSchema ? JSON.stringify({ status: 'completed', output, additions: [] }) : output
    event('item/completed', { item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text } })
    event('turn/completed', { turn: { id: turnId, status: 'completed' } })
  })
}

const button = (scope, name) => scope.getByRole('button', { name, exact: true })

test('node review keeps developer edits and staging intact, and Quick Chat blocks a stale rejection', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-review-')))
  let app
  t.after(async () => {
    await app?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  })
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(GIT_|CODEX_|OPENAI_|ELECTRON_RUN_AS_NODE$)/i.test(key)))
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: root,
    HOME: root, XDG_CONFIG_HOME: root, GRAPHIT_CODEX: process.execPath,
  })
  const folder = join(root, 'Website')
  mkdirSync(folder)
  const git = (...args) => execFileSync('git', args, { cwd: folder, env, windowsHide: true, stdio: 'pipe', encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Developer')
  git('config', 'user.email', 'dev@example.test')
  git('config', 'core.autocrlf', 'false')
  const navigation = join(folder, 'navigation.md')
  const footer = join(folder, 'footer.md')
  const base = 'Home\nProducts\nHelp\nBlog\nNews\nTeam\nJobs\n'
  writeFileSync(navigation, base)
  writeFileSync(footer, 'About us\n')
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  git('add', '.')
  git('commit', '-qm', 'Add website links')
  const staged = base.replace('Jobs', 'Careers')
  writeFileSync(navigation, staged)
  git('add', 'navigation.md')
  const working = staged.replace('News', 'Press')
  writeFileSync(navigation, working)
  const index = () => git('ls-files', '--stage')
  const before = index()

  const profile = join(root, 'profile')
  const id = 'review'
  const directory = join(profile, 'canvases', id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [{ id: 'site', folder }], canvases: [id], tabs: [id], activeId: id,
  }))
  const node = { id: 'links', title: 'Update links', instruction: 'Rename Home and Help.', x: 0, y: 0 }
  writeFileSync(join(directory, 'canvas.json'), JSON.stringify({
    id, projectId: 'site', graph: { title: 'Website', nodes: [node], edges: [] }, progress: [], activity: [],
  }))
  const main = resolve(process.argv[2] || 'dist/main.cjs')
  app = await _electron.launch({ args: [main, '--user-data-dir=' + profile], env })
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  const page = await app.firstWindow()
  const dialog = page.getByRole('dialog', { name: 'Git changes' })
  const unstaged = dialog.getByRole('group', { name: 'Unstaged', exact: true })
  const select = n => dialog.getByRole('checkbox', { name: 'Select change ' + n, exact: true })
  const accepted = dialog.getByRole('img', { name: 'Accepted change 1' })
  async function capture(view) {
    const directory = process.env.GRAPHIT_REVIEW_SHOTS
    if (!directory) return
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme })
      await dialog.screenshot({ path: join(directory, view + '-' + colorScheme + '.png') })
    }
  }

  await button(page, 'Run').click()
  await page.getByRole('button', { name: /1 \/ 1/ }).click()
  const inspector = page.getByRole('complementary', { name: 'Node' })
  await button(inspector, 'Git changes').click()
  await button(dialog.getByRole('group', { name: 'Staged', exact: true }), 'Diff for navigation.md').click()
  await dialog.getByText('+Careers', { exact: true }).waitFor()
  assert.equal(await dialog.getByRole('checkbox').count(), 0)
  await button(dialog, 'Back to Git changes').click()
  await button(unstaged, 'Diff for navigation.md').click()
  await dialog.getByText('Review without staging', { exact: true }).waitFor()
  await button(dialog, 'Comment on new line 1').click()
  const note = 'Keep Overview in the main navigation.'
  await dialog.getByRole('textbox', { name: 'Line comment' }).fill(note)
  await button(dialog, 'Save comment').click()
  await dialog.getByText(note, { exact: true }).waitFor()
  // Git puts the developer's unstaged change in the same hunk as the two proposals.
  await dialog.getByText('+Press', { exact: true }).waitFor()
  assert.equal(await dialog.getByRole('checkbox').count(), 2)
  await select(1).check()
  assert.equal(await select(2).isChecked(), false)
  await capture('selection')
  await button(dialog, 'Accept').click()
  await accepted.waitFor()
  const proposed = working.replace('Home', 'Overview').replace('Help', 'Contact')
  assert.equal(readFileSync(navigation, 'utf8'), proposed)
  assert.equal(index(), before)
  await button(dialog, 'Back to Git changes').click()
  await button(unstaged, 'Diff for navigation.md').click()
  await accepted.waitFor()
  await dialog.getByText(note, { exact: true }).waitFor()
  await select(2).check()
  await button(dialog, 'Reject').click()
  await button(dialog, 'Confirm rejection').waitFor()
  assert.equal(readFileSync(navigation, 'utf8'), proposed)
  await capture('confirmation')
  await button(dialog, 'Confirm rejection').click()
  await dialog.getByText('+Contact', { exact: true }).waitFor({ state: 'hidden' })
  await accepted.waitFor()
  await dialog.getByText(note, { exact: true }).waitFor()
  assert.equal(readFileSync(navigation, 'utf8'), working.replace('Home', 'Overview'))
  assert.equal(index(), before)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })

  const name = 'Quick Chat for Website'
  if (!await button(page, name).isVisible()) await button(page, 'Show sidebar').click()
  await button(page, name).click()
  const chat = page.getByRole('region', { name })
  const message = chat.getByRole('textbox', { name: 'Message' })
  await message.fill('Rename the footer link.')
  await message.press('Enter')
  await chat.getByRole('log').getByText('Updated footer.md', { exact: true }).waitFor()
  await button(chat, 'Git changes').click()
  await button(unstaged, 'Diff for navigation.md').click()
  await dialog.getByText('+Overview', { exact: true }).waitFor()
  assert.equal(await accepted.count(), 0)
  assert.equal(await dialog.getByText(note, { exact: true }).count(), 0)
  assert.equal(await dialog.getByRole('checkbox').count(), 0)
  await button(dialog, 'Back to Git changes').click()
  await button(unstaged, 'Diff for footer.md').click()
  await select(1).check()
  await button(dialog, 'Reject').click()
  await button(dialog, 'Confirm rejection').waitFor()
  writeFileSync(footer, 'Company history\n')
  await button(dialog, 'Confirm rejection').click()
  assert.match(await dialog.getByRole('alert').innerText(), /changed.*refresh/i)
  await capture('stale')
  assert.equal(readFileSync(footer, 'utf8'), 'Company history\n')
  assert.equal(index(), before)
  await button(dialog, 'Refresh').click()
  await dialog.getByText('+Company history', { exact: true }).waitFor()
  assert.equal(await dialog.getByRole('checkbox').count(), 0)
})
