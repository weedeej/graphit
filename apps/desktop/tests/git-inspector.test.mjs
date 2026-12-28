// After building, run node tests/git-inspector.test.mjs [path/to/main.cjs].
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { _electron } from 'playwright-core'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const group = (scope, name) => scope.getByRole('group', { name, exact: true })
const evidence = scope => scope.getByRole('img', { name: /Codex reported editing this file/ })

test('Git changes separates the selected project from a node’s linked worktree and Quick Chat', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-git-')))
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
  const repo = join(root, 'Website')
  const project = { id: 'site', folder: join(repo, 'src') }
  const linked = join(root, 'Preview')
  const plain = { id: 'notes', folder: join(root, 'Notes') }
  mkdirSync(plain.folder)
  mkdirSync(project.folder, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, windowsHide: true, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Developer')
  git('config', 'user.email', 'dev@example.test')
  const file = 'src/footer.ts'
  writeFileSync(join(repo, file), 'export const footer = "Original"\n')
  writeFileSync(join(repo, 'links.md'), 'Home\n')
  git('add', '.')
  git('commit', '-qm', 'Add the site footer')
  git('worktree', 'add', '-q', '-b', 'preview', linked)
  writeFileSync(join(repo, 'links.md'), 'About\n')
  git('commit', '-qam', 'Link to About')
  writeFileSync(join(linked, 'links.md'), 'Contact\n')
  git('-C', linked, 'commit', '-qam', 'Link to Contact')
  assert.throws(() => git('merge', 'preview'), { status: 1 })
  writeFileSync(join(repo, file), 'export const footer = "Staged"\n')
  git('add', file)
  writeFileSync(join(repo, file), 'export const footer = "Working"\n')
  writeFileSync(join(linked, file), 'export const footer = "Preview"\n')

  // Both checkouts have the same changed path. Only the linked one has evidence of a node edit.
  const profile = join(root, 'profile')
  const id = 'review'
  const folder = join(profile, 'canvases', id)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [project, plain], canvases: [id], tabs: [id], activeId: id,
  }))
  const node = { id: 'footer', title: 'Update footer', instruction: 'Update the preview footer.', x: 0, y: 0 }
  writeFileSync(join(folder, 'canvas.json'), JSON.stringify({
    id, projectId: project.id, graph: { title: 'Review', nodes: [node], edges: [] },
    progress: [{ nodeId: node.id, status: 'completed' }],
    activity: [{ nodeId: node.id, id: 'edit', kind: 'tool', status: 'completed',
      text: 'Edited src/footer.ts', editedPaths: [join(linked, file)] }],
  }))
  const main = resolve(process.argv[2] || 'dist/main.cjs')
  app = await _electron.launch({ args: [main, '--user-data-dir=' + profile], env })
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  const page = await app.firstWindow()
  const panel = page.getByRole('complementary', { name: 'Node' })
  const dialog = page.getByRole('dialog', { name: 'Git changes' })
  const checkout = group(dialog, repo)
  const preview = group(dialog, linked)
  await button(page, node.title).click()
  await button(panel, 'Git changes').click()
  await checkout.getByText('main', { exact: true }).waitFor()
  await preview.getByText('preview', { exact: true }).waitFor()
  await button(group(checkout, 'Conflicted'), 'Diff for links.md').waitFor()
  await button(group(preview, 'Unstaged'), 'Diff for ' + file).waitFor()
  assert.equal(await evidence(preview).count(), 1)
  assert.equal(await evidence(checkout).count(), 0)

  await button(group(checkout, 'Staged'), 'Diff for ' + file).click()
  await dialog.getByText('+export const footer = "Staged"').waitFor()
  assert.doesNotMatch(await dialog.innerText(), /"Working"/)
  await button(dialog, 'History').click()
  await dialog.getByText('Add the site footer').waitFor()
  await button(dialog, 'Back to Git changes').click()
  await button(group(checkout, 'Unstaged'), 'Diff for ' + file).click()
  await dialog.getByText('+export const footer = "Working"').waitFor()
  await button(dialog, 'Back to Git changes').click()

  writeFileSync(join(repo, 'draft.md'), 'Review footer\n')
  await button(dialog, 'Refresh').click()
  await button(group(checkout, 'Untracked'), 'History for draft.md').click()
  await dialog.getByText('No history').waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })

  async function openChat(name) {
    if (!await button(page, name).isVisible()) await button(page, 'Show sidebar').click()
    await button(page, name).click()
    await button(page.getByRole('region', { name }), 'Git changes').click()
  }
  await openChat('Quick Chat for src')
  await button(group(checkout, 'Untracked'), 'Diff for draft.md').waitFor()
  assert.equal(await preview.count(), 0)
  assert.equal(await evidence(dialog).count(), 0)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await button(page, 'Close chat').click()
  await openChat('Quick Chat for Notes')
  await dialog.getByText('No Git repository').waitFor()
  assert.equal(await checkout.count(), 0)
})
