// After building, run node tests/git-adoption-commit.test.mjs [path/to/main.cjs].
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import test from 'node:test'
import { _electron } from 'playwright-core'

const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true })
const button = (scope, name) => role(scope, 'button', name)

test('adopt changes from isolated branches and commit only those hunks, keeping local edits', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-adopt-')))
  const folder = join(root, 'Website')
  const profile = join(root, 'profile')
  let app
  t.after(async () => {
    await app?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  })
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(GIT_|CODEX_|OPENAI_|ELECTRON_RUN_AS_NODE$)/i.test(key)))
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: root,
    HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root, GRAPHIT_CODEX: join(root, 'no-codex'),
  })
  mkdirSync(folder)
  const git = (...args) => execFileSync('git', args, { cwd: folder, env, windowsHide: true, stdio: 'pipe', encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Developer')
  git('config', 'user.email', 'dev@example.test')
  git('config', 'core.autocrlf', 'false')
  const navigation = join(folder, 'navigation.md')
  const footer = join(folder, 'footer.md')
  const base = 'Home\nProducts\nServices\nPricing\nPartners\nContact\nHelp\nDocs\n' +
    'News\nTeam\nPress\nStore\nEvents\nFAQ\nSupport\nBlog\nJobs\n'
  writeFileSync(navigation, base)
  writeFileSync(footer, 'About us\n')
  git('add', '.')
  git('commit', '-qm', 'Website links')
  const head = git('rev-parse', 'HEAD').trim()
  // Leave a staged hunk between the two alternatives' edits and a draft in another file.
  const staged = base.replace('News', 'Announcements')
  writeFileSync(navigation, staged)
  git('add', 'navigation.md')
  writeFileSync(footer, 'Draft footer\n')
  const initialStatus = git('status', '--porcelain')

  const id = 'review'
  const directory = join(profile, 'canvases', id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [{ id: 'site', folder }], canvases: [id], tabs: [id], activeId: id,
  }))
  const node = { id: 'links', title: 'Review links', instruction: 'Review website links.', x: 0, y: 0 }
  writeFileSync(join(directory, 'canvas.json'), JSON.stringify({
    id, projectId: 'site', graph: { title: 'Website', nodes: [node], edges: [] }, activity: [],
    progress: [{ nodeId: node.id, status: 'completed', output: 'Rename Home and Jobs.', resultRevisions: [{ root: folder, head }] }],
  }))
  const main = resolve(process.argv[2] || 'dist/main.cjs')
  app = await _electron.launch({ args: [main, '--user-data-dir=' + profile], env })
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  const page = await app.firstWindow()
  const panel = role(page, 'complementary', 'Node')
  async function capture(view) {
    const directory = process.env.GRAPHIT_TEST_SCREENSHOTS
    if (!directory) return
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme })
      await page.screenshot({ path: join(directory, view + '-' + colorScheme + '.png'), animations: 'disabled' })
    }
    await page.emulateMedia({ colorScheme: null })
  }

  await button(page, node.title).click()
  async function alternative(name, home, jobs) {
    const title = 'Try an isolated branch'
    const dialog = role(page, 'dialog', title)
    await button(panel, title).click()
    await dialog.getByText(head).waitFor()
    await role(dialog, 'textbox', 'New branch').fill(name)
    await role(dialog, 'textbox', 'Alternative instructions').fill('Use ' + home + ' and ' + jobs + '.')
    await button(dialog, 'Create branch').click()
    await page.getByRole('tab', { name, selected: true }).waitFor()
    const path = await page.getByRole('button', { name: /^Choose workspace folder, currently / }).getAttribute('title')
    assert.ok(realpathSync.native(path).startsWith(root + sep))
    assert.equal(git('-C', path, 'branch', '--show-current').trim(), name)
    writeFileSync(join(path, 'navigation.md'), base.replace('Home', home).replace('Jobs', jobs))
    await role(page, 'tab', 'Website').click()
    if (!await panel.isVisible()) await button(page, node.title).click()
    return path
  }
  const left = await alternative('overview', 'Overview', 'Openings')
  git('-C', left, 'commit', '-qam', 'Try Overview and Openings')
  const right = await alternative('careers', 'Start', 'Careers')
  const alternatives = () => [left, right].map(path => ({
    branch: git('-C', path, 'branch', '--show-current'), head: git('-C', path, 'rev-parse', 'HEAD'),
    index: git('-C', path, 'ls-files', '--stage'), edits: git('-C', path, 'diff'),
  }))
  const before = alternatives()

  const comparison = role(page, 'dialog', 'Compare alternatives')
  await button(panel, 'Compare alternatives').click()
  await role(comparison, 'group', 'Destination').getByText('main', { exact: true }).waitFor()
  await role(role(comparison, 'region', 'overview'), 'checkbox', 'Select change 1').check()
  await role(role(comparison, 'region', 'careers'), 'checkbox', 'Select change 2').check()
  await capture('compare')
  await button(comparison, 'Review combined diff').click()
  await button(comparison, 'Apply locally').waitFor()
  const combined = await comparison.innerText()
  assert.match(combined, /\+Overview/)
  assert.match(combined, /\+Careers/)
  assert.doesNotMatch(combined, /Openings|\+Start|Announcements|footer\.md/)
  assert.equal(readFileSync(navigation, 'utf8'), staged)
  await capture('adopt')
  await button(comparison, 'Apply locally').click()
  await comparison.waitFor({ state: 'hidden' })
  const selected = base.replace('Home', 'Overview').replace('Jobs', 'Careers')
  const working = selected.replace('News', 'Announcements')
  assert.equal(readFileSync(navigation, 'utf8'), working)
  assert.equal(git('show', ':navigation.md'), staged)

  const chat = 'Quick Chat for Website'
  if (!await button(page, chat).isVisible()) await button(page, 'Show sidebar').click()
  await button(page, chat).click()
  await button(role(page, 'region', chat), 'Git changes').click()
  const changes = role(page, 'dialog', 'Git changes')
  const unstaged = role(changes, 'group', 'Unstaged')
  await button(unstaged, 'Diff for navigation.md').click()
  await button(changes, 'Stage hunk 2').waitFor()
  await capture('stage')
  await button(changes, 'Stage file').click()
  await button(changes, 'Review commit').click()
  const include = n => role(changes, 'checkbox', 'Include hunk ' + n + ' of navigation.md')
  await include(1).check()
  await include(3).check()
  assert.equal(await include(2).isChecked(), false)
  const preview = role(changes, 'region', 'Commit diff')
  await preview.getByText('+Careers', { exact: true }).scrollIntoViewIfNeeded()
  const patch = await preview.textContent()
  assert.match(patch, /\+Overview/)
  assert.doesNotMatch(patch, /Announcements|footer\.md/)
  await role(changes, 'textbox', 'Commit message').fill('Rename Home and Jobs')
  await capture('commit')
  await button(changes, 'Commit locally').click()
  await button(changes, 'Review commit').waitFor()
  assert.equal(git('branch', '--show-current').trim(), 'main')
  assert.equal(git('rev-parse', 'main^').trim(), head)
  assert.equal(git('show', '--format=', 'main'), patch)
  assert.equal(git('show', 'main:navigation.md'), selected)
  assert.equal(git('show', ':navigation.md'), working)
  assert.equal(readFileSync(navigation, 'utf8'), working)
  assert.equal(readFileSync(footer, 'utf8'), 'Draft footer\n')
  assert.equal(git('status', '--porcelain'), initialStatus)
  assert.deepEqual(alternatives(), before)
  assert.equal(git('remote'), '')
})
