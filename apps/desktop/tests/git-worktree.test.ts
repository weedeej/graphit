// node_modules/.bin/esbuild tests/git-worktree.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { gitChanges } from '../src/git-changes'
import { createWorktree, resultRevisions, verifyWorktree } from '../src/git-worktree'

function project(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-experiment-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'source checkout')
  const parent = join(base, 'profile', 'worktrees')
  mkdirSync(root)
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', windowsHide: true, stdio: 'pipe',
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(base, 'empty-config') },
  }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Graphit Test')
  git('config', 'user.email', 'test@example.invalid')
  const file = join(root, 'file.txt')
  writeFileSync(file, 'result')
  git('add', 'file.txt')
  git('commit', '-m', 'Result')
  const revision = git('rev-parse', 'HEAD')
  return { base, parent, root, file, git, revision }
}

test('independent branches use the reviewed result commit and leave all original changes in place', async t => {
  const { parent, root, file, git, revision } = project(t)
  const [result] = await resultRevisions(root, [file])
  assert.deepEqual(result, { root, head: revision })
  writeFileSync(file, 'newer commit')
  git('commit', '-am', 'Later change')
  writeFileSync(file, 'index')
  git('add', 'file.txt')
  writeFileSync(file, 'working copy')
  writeFileSync(join(root, 'draft.txt'), 'draft')
  const [repo] = await gitChanges(root, [file])
  const first = await createWorktree(parent, repo, result.head, 'experiment/one')
  verifyWorktree(first.folder, first.checkout)
  assert.equal(git('-C', first.folder, 'branch', '--show-current'), 'experiment/one')
  assert.equal(git('-C', first.folder, 'rev-parse', 'HEAD'), revision)
  assert.equal(git('-C', first.folder, 'status', '--porcelain'), '')
  assert.equal(existsSync(join(first.folder, 'draft.txt')), false)
  writeFileSync(join(first.folder, 'file.txt'), 'first experiment')
  git('-C', first.folder, 'commit', '-am', 'First experiment')
  verifyWorktree(first.folder, first.checkout)
  const second = await createWorktree(parent, repo, result.head, 'experiment/two')
  assert.notEqual(second.folder, first.folder)
  assert.equal(readFileSync(join(second.folder, 'file.txt'), 'utf8'), 'result')
  assert.equal(readFileSync(join(first.folder, 'file.txt'), 'utf8'), 'first experiment')
  assert.deepEqual(await gitChanges(root, [file]), [repo])
  assert.equal(git('show', ':file.txt'), 'index')
  assert.equal(readFileSync(file, 'utf8'), 'working copy')
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), 'draft')
})

test('a changed preview or withdrawn result does not create a branch or directory', async t => {
  const { parent, root, file, git, revision } = project(t)
  const [clean] = await gitChanges(root, [])
  writeFileSync(file, 'working copy')
  await assert.rejects(createWorktree(parent, clean, revision, 'attempt'), /changed/)
  const [dirty] = await gitChanges(root, [])
  git('add', 'file.txt')
  await assert.rejects(createWorktree(parent, dirty, revision, 'attempt'), /changed/)
  const [staged] = await gitChanges(root, [])
  git('switch', '-c', 'other')
  await assert.rejects(createWorktree(parent, staged, revision, 'attempt'), /changed/)
  const [current] = await gitChanges(root, [])
  await assert.rejects(createWorktree(parent, current, revision, 'attempt', () => {
    throw new Error('Result replaced')
  }), /replaced/)
  assert.equal(git('branch', '--list', 'attempt'), '')
  assert.equal(existsSync(parent), false)
})

test('creation rejects existing branches, unsafe names, invalid revisions and paths inside the source', async t => {
  const { parent, root, git, revision } = project(t)
  const [repo] = await gitChanges(root, [])
  for (const name of ['main', '--force', '../escape', 'refs/heads/alias', '@{-1}', 'invalid..name']) {
    await assert.rejects(createWorktree(parent, repo, revision, name), /branch/)
  }
  await assert.rejects(createWorktree(parent, repo, 'HEAD', 'test'), /commit/)
  await assert.rejects(createWorktree(parent, repo, '0'.repeat(revision.length), 'test'), /commit/)
  await assert.rejects(createWorktree(join(root, 'nested'), repo, revision, 'test'), /outside/)
  assert.equal(git('branch', '--list'), '* main')
  assert.equal(existsSync(parent), false)
  assert.equal(existsSync(join(root, 'nested')), false)
})

test('a switched, detached, missing or replaced checkout cannot be reused', async t => {
  const { base, parent, root, git, revision } = project(t)
  const [repo] = await gitChanges(root, [])
  const { folder, checkout } = await createWorktree(parent, repo, revision, 'alternative')
  git('-C', folder, 'switch', '-c', 'different')
  assert.throws(() => verifyWorktree(folder, checkout), /worktree/)
  git('-C', folder, 'switch', '--detach')
  assert.throws(() => verifyWorktree(folder, checkout), /worktree/)
  git('-C', folder, 'switch', 'alternative')
  verifyWorktree(folder, checkout)
  renameSync(folder, join(base, 'original'))
  assert.throws(() => verifyWorktree(folder, checkout), /worktree/)
  git('clone', '--local', '--branch', 'alternative', root, folder)
  assert.throws(() => verifyWorktree(folder, checkout), /worktree/)
})

test('a new worktree uses the selected objects and Git line endings even if the source experiment moves', async t => {
  const { base, parent, root, file, git, revision } = project(t)
  git('config', 'core.autocrlf', 'true')
  writeFileSync(file, 'new line\n')
  git('commit', '-am', 'Text file')
  git('replace', git('rev-parse', revision + ':file.txt'), git('rev-parse', 'HEAD:file.txt'))
  const [repo] = await gitChanges(root, [])
  const first = await createWorktree(parent, repo, revision, 'earlier')
  assert.equal(readFileSync(join(first.folder, 'file.txt'), 'utf8'), 'result')
  const [linked] = await gitChanges(first.folder, [])
  const second = await createWorktree(parent, linked, repo.head!, 'later')
  assert.equal(readFileSync(join(second.folder, 'file.txt'), 'utf8'), 'new line\r\n')
  assert.equal(git('-C', second.folder, 'status', '--porcelain'), '')
  git('worktree', 'move', first.folder, join(base, 'relocated'))
  verifyWorktree(second.folder, second.checkout)
})

test('creation skips hooks and external filters including branch-specific checkout drivers', async t => {
  const { base, parent, root, git } = project(t)
  writeFileSync(join(root, '.gitattributes'), '*.txt filter=custom\n')
  git('add', '.gitattributes')
  git('commit', '-m', 'Attributes')
  const marker = join(base, 'helper-ran').replaceAll('\\', '/')
  for (const hook of ['post-checkout', 'reference-transaction']) {
    writeFileSync(join(root, '.git', 'hooks', hook), '#!/bin/sh\necho hook >> "' + marker + '"\n', { mode: 0o755 })
  }
  const config = join(base, 'branch-config')
  git('config', '--file', config, 'filter.custom.smudge', 'echo filter >> "' + marker + '" && cat')
  git('config', '--file', config, 'filter.custom.required', 'true')
  git('config', 'includeIf.onbranch:alternative.path', config.replaceAll('\\', '/'))
  const [repo] = await gitChanges(root, [])
  const { folder } = await createWorktree(parent, repo, repo.head!, 'alternative')
  assert.equal(existsSync(marker), false)
  assert.equal(readFileSync(join(folder, 'file.txt'), 'utf8'), 'result')
})

test('result revisions include edited repositories independently of missing or unborn checkouts', async t => {
  const { base, root, file, git, revision } = project(t)
  const first = join(base, 'unborn')
  git('init', '-b', 'main', first)
  const second = join(base, 'linked')
  git('worktree', 'add', '--detach', second, revision)
  assert.deepEqual(await resultRevisions(first, [file, join(second, 'missing.txt'), file]), [
    { root, head: revision }, { root: second, head: revision },
  ])
  assert.deepEqual(await resultRevisions(base, []), [])
})
