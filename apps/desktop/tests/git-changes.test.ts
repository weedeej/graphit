// node_modules/.bin/esbuild tests/git-changes.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { gitChanges, gitFile } from '../src/git-changes'
import type { GitFileRequest } from '../src/git-types'

function workspace(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-git-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return base
}

function repository(t: TestContext) {
  const base = workspace(t)
  const root = join(base, 'test project')
  mkdirSync(root)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', windowsHide: true, stdio: 'pipe',
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(base, 'empty-config') },
  }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Graphit Test')
  git('config', 'user.email', 'test@example.invalid')
  function commit(message: string) {
    git('add', '-A')
    git('commit', '-m', message)
  }
  return { base, root, git, commit }
}

test('a nested folder shows the checkout and separates index, working tree and untracked diffs', async t => {
  const { root, git, commit } = repository(t)
  const folder = join(root, 'src')
  mkdirSync(folder)
  const path = 'src/code [a].txt'
  const other = 'src/code a.txt'
  const edits = [join(root, path)]
  writeFileSync(join(root, path), 'baseline\n')
  commit('Introduce bracketed file')
  writeFileSync(join(root, other), 'unrelated\n')
  commit('Introduce other file')
  writeFileSync(join(root, path), 'in index\n')
  writeFileSync(join(root, other), 'unrelated change\n')
  git('add', '-u')
  writeFileSync(join(root, path), 'working copy\n')
  mkdirSync(join(root, 'new folder'))
  const untracked = 'new folder/note.txt'
  writeFileSync(join(root, untracked), 'new content\n')

  const repos = await gitChanges(folder, edits)
  assert.equal(repos.length, 1)
  const [repo] = repos
  assert.equal(repo.root, root)
  assert.equal(repo.branch, 'main')
  assert.equal(repo.head, git('rev-parse', 'HEAD'))
  assert.deepEqual(repo.changes.map(c => [c.group, c.path, c.reportedEdit]).sort(), [
    ['staged', path, true], ['unstaged', path, true], ['staged', other, false], ['untracked', untracked, false],
  ].sort())
  const read = (request: Omit<GitFileRequest, 'root'>) => gitFile(folder, edits, { root, ...request })
  const index = await read({ path, group: 'staged', view: 'diff' })
  assert.match(index, /-baseline\r?\n\+in index/)
  assert.doesNotMatch(index, /working copy|unrelated/)
  const work = await read({ path, group: 'unstaged', view: 'diff' })
  assert.match(work, /-in index\r?\n\+working copy/)
  assert.doesNotMatch(work, /baseline|unrelated/)
  const history = await read({ path, group: 'staged', view: 'history' })
  assert.match(history, /Introduce bracketed file/)
  assert.doesNotMatch(history, /Introduce other file/)
  assert.match(await read({ path: untracked, group: 'untracked', view: 'diff' }), /\+new content/)
  assert.equal(await read({ path: untracked, group: 'untracked', view: 'history' }), '')
})

test('a linked worktree keeps its own branch, diff and edit evidence even with matching paths', async t => {
  const { base, root, git, commit } = repository(t)
  const path = 'same.txt'
  writeFileSync(join(root, path), 'base\n')
  commit('Shared ancestor')
  const linked = join(base, 'linked checkout')
  git('worktree', 'add', '-b', 'topic/work', linked)
  writeFileSync(join(root, path), 'primary change\n')
  writeFileSync(join(linked, path), 'linked change\n')
  const edits = [join(linked, path)]
  const repos = await gitChanges(root, edits)
  assert.deepEqual(repos.map(r => [r.root, r.branch, r.changes.map(c => [c.path, c.reportedEdit])]).sort(), [
    [root, 'main', [[path, false]]], [linked, 'topic/work', [[path, true]]],
  ].sort())
  const diff = await gitFile(root, edits, { root: linked, path, group: 'unstaged', view: 'diff' })
  assert.match(diff, /\+linked change/)
  assert.doesNotMatch(diff, /primary change/)
  assert.deepEqual((await gitChanges(linked, [])).map(r => [r.root, r.branch]), [[linked, 'topic/work']])
})

test('an unresolved merge appears once under conflicts and its diff shows both sides', async t => {
  const { root, git, commit } = repository(t)
  const path = 'conflict.txt'
  writeFileSync(join(root, path), 'base\n')
  commit('Common ancestor')
  git('switch', '-c', 'topic')
  writeFileSync(join(root, path), 'topic version\n')
  commit('Topic')
  git('switch', 'main')
  writeFileSync(join(root, path), 'main version\n')
  commit('Main')
  assert.throws(() => git('merge', 'topic'))
  const [repo] = await gitChanges(root, [])
  assert.deepEqual(repo.changes.map(c => [c.group, c.path, c.reportedEdit]), [['conflicted', path, false]])
  const diff = await gitFile(root, [], { root, path, group: 'conflicted', view: 'diff' })
  assert.match(diff, /main version/)
  assert.match(diff, /topic version/)
})

test('a staged rename retains its previous history and separate unstaged changes', async t => {
  const { root, git, commit } = repository(t)
  const original = 'old name.txt'
  const path = 'new name.txt'
  writeFileSync(join(root, original), 'original\n')
  commit('Previous name')
  git('mv', original, path)
  writeFileSync(join(root, path), 'edited after rename\n')
  const [repo] = await gitChanges(root, [])
  assert.deepEqual(repo.changes.map(c => [c.group, c.path]).sort(), [['staged', path], ['unstaged', path]])
  assert.equal(repo.changes.find(c => c.group === 'staged')?.originalPath, original)
  const rename = await gitFile(root, [], { root, path, group: 'staged', view: 'diff' })
  assert.match(rename, /old name\.txt/)
  assert.match(rename, /new name\.txt/)
  assert.doesNotMatch(rename, /edited after rename/)
  assert.match(await gitFile(root, [], { root, path, group: 'unstaged', view: 'diff' }), /\+edited after rename/)
  assert.match(await gitFile(root, [], { root, path, group: 'staged', view: 'history' }), /Previous name/)
})

test('a folder outside Git has no repository, while an unborn branch and detached HEAD are distinct', async t => {
  const { base, root, git, commit } = repository(t)
  assert.deepEqual(await gitChanges(base, []), [])
  assert.deepEqual(await gitChanges(root, []), [{ root, branch: 'main', head: null, changes: [] }])
  writeFileSync(join(root, 'file.txt'), 'first\n')
  commit('Initial')
  git('switch', '--detach')
  assert.deepEqual(await gitChanges(root, []), [{ root, branch: null, head: git('rev-parse', 'HEAD'), changes: [] }])
})

test('file details refuse foreign, clean and stale selections even if another branch has the same path', async t => {
  const { root, git, commit } = repository(t)
  const foreign = repository(t)
  const path = 'changed.txt'
  writeFileSync(join(root, path), 'original\n')
  writeFileSync(join(root, 'clean.txt'), 'untouched\n')
  commit('Files')
  writeFileSync(join(root, path), 'change\n')
  writeFileSync(join(foreign.root, path), 'foreign change\n')
  const request: GitFileRequest = { root, path, group: 'unstaged', view: 'diff' }
  await assert.rejects(gitFile(root, [], { ...request, root: foreign.root, group: 'untracked' }))
  await assert.rejects(gitFile(root, [], { ...request, path: 'clean.txt', view: 'history' }))
  const [{ branch, head }] = await gitChanges(root, [])
  const selected = { ...request, branch, head }
  assert.match(await gitFile(root, [], selected), /\+change/)
  git('switch', '-c', 'another')
  await assert.rejects(gitFile(root, [], selected))
  const refreshed = { ...selected, branch: 'another' }
  assert.match(await gitFile(root, [], refreshed), /\+change/)
  git('commit', '--allow-empty', '-m', 'New head')
  await assert.rejects(gitFile(root, [], refreshed))
  git('restore', path)
  await assert.rejects(gitFile(root, [], request))
})

test('inspecting changes does not run repository-configured helpers', async t => {
  const { base, root, git, commit } = repository(t)
  const path = 'file.txt'
  writeFileSync(join(root, '.gitattributes'), '*.txt filter=local diff=local\n')
  writeFileSync(join(root, path), 'original\n')
  commit('Before')
  writeFileSync(join(root, path), 'working copy\n')
  for (const key of ['core.fsmonitor', 'filter.local.clean', 'filter.local.process', 'diff.local.command', 'diff.local.textconv']) {
    git('config', key, 'echo helper >> ../helper-ran')
  }
  const [repo] = await gitChanges(root, [])
  assert.deepEqual(repo.changes.map(c => c.path), [path])
  assert.match(await gitFile(root, [], { root, path, group: 'unstaged', view: 'diff' }), /\+working copy/)
  assert.match(await gitFile(root, [], { root, path, group: 'unstaged', view: 'history' }), /Before/)
  assert.equal(existsSync(join(base, 'helper-ran')), false)
})
