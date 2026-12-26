// After building, run node tests/git-commit.test.mjs [path/to/main.cjs].
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { _electron } from 'playwright-core'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })

test('node review stages hunks and cancels safely, then Quick Chat commits only the reviewed diff', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-commit-')))
  let app
  t.after(async () => {
    await app?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  })
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(GIT_|CODEX_|OPENAI_|ELECTRON_RUN_AS_NODE$)/i.test(key)))
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: root,
    HOME: root, XDG_CONFIG_HOME: root, GRAPHIT_CODEX: join(root, 'no-codex'),
  })
  const folder = join(root, 'Website')
  mkdirSync(folder)
  const git = (...args) => execFileSync('git', args, { cwd: folder, env, windowsHide: true, stdio: 'pipe', encoding: 'utf8' })
  const snapshot = () => ({
    head: git('rev-parse', 'HEAD'), index: git('ls-files', '--stage'), edits: git('diff', 'HEAD'),
  })
  git('init', '-q', '-b', 'site-links')
  git('config', 'user.name', 'Developer')
  git('config', 'user.email', 'dev@example.test')
  git('config', 'core.autocrlf', 'false')
  const navigation = join(folder, 'navigation.md')
  const footer = join(folder, 'footer.md')
  const title = join(folder, 'title.md')
  const base = 'Home\nProducts\nServices\nPricing\nPartners\nContact\nHelp\nDocs\n' +
    'Jobs\nNews\nTeam\nPress\nStore\nEvents\nFAQ\nSupport\nBlog\n'
  writeFileSync(navigation, base)
  writeFileSync(footer, 'About us\n')
  writeFileSync(title, 'Website\n')
  git('add', '.')
  git('commit', '-qm', 'Add website links')
  // Navigation has two independently staged hunks and one unstaged hunk.
  const staged = base.replace('Home', 'Overview').replace('Jobs', 'Careers')
  const working = staged.replace('Blog', 'Journal')
  writeFileSync(navigation, staged)
  writeFileSync(footer, 'Our story\n')
  writeFileSync(title, 'New title\n')
  git('add', '.')
  writeFileSync(navigation, working)
  writeFileSync(title, 'Draft title\n')
  const initial = snapshot()

  const profile = join(root, 'profile')
  const id = 'review'
  const directory = join(profile, 'canvases', id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [{ id: 'site', folder }], canvases: [id], tabs: [id], activeId: id,
  }))
  const node = { id: 'links', title: 'Update links', instruction: 'Rename website links.', x: 0, y: 0 }
  writeFileSync(join(directory, 'canvas.json'), JSON.stringify({
    id, projectId: 'site', graph: { title: 'Website', nodes: [node], edges: [] }, progress: [], activity: [],
  }))
  const main = resolve(process.argv[2] || 'dist/main.cjs')
  app = await _electron.launch({ args: [main, '--user-data-dir=' + profile], env })
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  const page = await app.firstWindow()
  const dialog = page.getByRole('dialog', { name: 'Git changes' })
  const group = name => dialog.getByRole('group', { name, exact: true })
  const diff = (name, path) => button(group(name), 'Diff for ' + path)
  const action = name => button(dialog, name)
  const include = name => dialog.getByRole('checkbox', { name: 'Include ' + name, exact: true })
  const review = button(group('Staged'), 'Review commit')
  const preview = dialog.getByRole('region', { name: 'Commit diff' })
  const message = dialog.getByRole('textbox', { name: 'Commit message' })
  const commit = action('Commit locally')
  const alert = dialog.getByRole('alert')
  async function capture(view) {
    const directory = process.env.GRAPHIT_COMMIT_SHOTS
    if (!directory) return
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme })
      await dialog.screenshot({ path: join(directory, view + '-' + colorScheme + '.png') })
    }
  }

  await button(page, node.title).click()
  await button(page.getByRole('complementary', { name: 'Node' }), 'Git changes').click()
  await diff('Staged', 'navigation.md').click()
  await action('Unstage hunk 1').click()
  await diff('Unstaged', 'navigation.md').click()
  assert.equal(git('show', ':navigation.md'), base.replace('Jobs', 'Careers'))
  assert.equal(git('diff', 'HEAD'), initial.edits)
  await action('Stage hunk 2').waitFor()
  await capture('stage')
  writeFileSync(navigation, working.replace('Overview', 'Welcome'))
  const edited = snapshot()
  await action('Stage hunk 1').click()
  assert.match(await alert.innerText(), /refresh/i)
  assert.deepEqual(snapshot(), edited)
  await action('Refresh').click()
  await dialog.getByText('+Welcome', { exact: true }).waitFor()
  await action('Stage hunk 1').click()
  await review.waitFor()
  assert.equal(git('show', ':navigation.md'), staged.replace('Overview', 'Welcome'))
  const beforeCancel = snapshot()
  assert.equal(beforeCancel.edits, edited.edits)

  await review.click()
  await include('hunk 1 of navigation.md').check()
  await preview.filter({ hasText: '+Welcome' }).waitFor()
  assert.doesNotMatch(await preview.innerText(), /Careers|Journal|footer.md|title.md/)
  assert.equal(await commit.isDisabled(), true)
  await message.fill('Rename Home')
  await capture('node-commit')
  await action('Cancel').click()
  await review.waitFor()
  assert.deepEqual(snapshot(), beforeCancel)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })

  const name = 'Quick Chat for Website'
  if (!await button(page, name).isVisible()) await button(page, 'Show sidebar').click()
  await button(page, name).click()
  await button(page.getByRole('region', { name }), 'Git changes').click()
  await diff('Staged', 'footer.md').click()
  await action('Unstage file').click()
  await diff('Unstaged', 'footer.md').click()
  assert.equal(git('show', ':footer.md'), 'About us\n')
  await action('Stage file').click()
  await review.click()
  assert.deepEqual(snapshot(), beforeCancel)
  await include('footer.md').check()
  await preview.filter({ hasText: '+Our story' }).waitFor()
  await message.fill('Rename footer')
  // Replace the staged content after preview. Committing the old selection must fail.
  writeFileSync(footer, 'Our history\n')
  git('add', 'footer.md')
  const changed = snapshot()
  await commit.click()
  assert.match(await alert.innerText(), /refresh/i)
  assert.equal(await commit.isDisabled(), true)
  assert.deepEqual(snapshot(), changed)
  await action('Refresh').click()
  await alert.waitFor({ state: 'hidden' })
  await include('footer.md').check()
  await preview.filter({ hasText: '+Our history' }).waitFor()
  await include('hunk 1 of navigation.md').check()
  await preview.filter({ hasText: '+Welcome' }).waitFor()
  await dialog.getByText('site-links', { exact: true }).filter({ visible: true }).waitFor()
  const text = 'Rename home and footer links'
  await message.fill(text)
  const displayed = await preview.textContent()
  assert.match(displayed, /\+Our history/)
  assert.doesNotMatch(displayed, /Careers|Journal|title.md/)
  await capture('commit')
  assert.deepEqual(snapshot(), changed)
  assert.equal(changed.head, initial.head)
  await commit.click()
  await review.waitFor()
  assert.equal(git('rev-parse', 'HEAD^'), initial.head)
  assert.equal(git('log', '-1', '--format=%s').trim(), text)
  assert.equal(git('show', '--format=', 'HEAD'), displayed)
  assert.equal(git('show', 'HEAD:navigation.md'), base.replace('Home', 'Welcome'))
  assert.equal(git('show', 'HEAD:footer.md'), 'Our history\n')
  assert.equal(git('ls-files', '--stage'), changed.index)
  assert.equal(git('diff', initial.head.trim()), changed.edits)
})
