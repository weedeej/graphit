// node_modules/.bin/esbuild tests/worktree-boundary.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { worktreeBoundary } from '../src/worktree-boundary'

function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-worktree-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'app')
  const other = join(root, 'app-old')
  mkdirSync(workspace)
  mkdirSync(other)
  return { workspace, other, root }
}

test('experiments accept new paths in the worktree and reject ambiguous, invalid or external edits', t => {
  const { workspace, other } = setup(t)
  writeFileSync(join(workspace, 'entry'), '')
  const boundary = worktreeBoundary(workspace)
  for (const path of ['entry', './src/page.ts', 'docs/new/file', join(workspace, 'new', 'index')]) {
    boundary.check(path)
  }
  for (const path of ['', ' ', 'src/*.ts', 'a?b', 'a\0b', '../app-old', 'src/../../other', 'entry/file', join(other, 'index')]) {
    assert.throws(() => worktreeBoundary(workspace).check(path), /worktree/)
  }
})

test('a link inside an experiment cannot redirect an edit to another checkout or a dangling target', t => {
  const { workspace, other } = setup(t)
  const source = join(workspace, 'src')
  const link = join(workspace, 'alias')
  mkdirSync(source)
  symlinkSync(source, link, 'junction')
  const boundary = worktreeBoundary(workspace)
  boundary.check('alias/new/file')
  unlinkSync(link)
  symlinkSync(other, link, 'junction')
  assert.throws(() => boundary.check(join(link, 'new', 'file')), /outside the experiment worktree/)
  assert.throws(() => worktreeBoundary(workspace).check('alias/file'), /outside the experiment worktree/)
  unlinkSync(link)
  symlinkSync(join(workspace, 'gone'), link, 'junction')
  assert.throws(() => worktreeBoundary(workspace).check('alias/new'), /worktree/)
})

test('an experiment cannot follow its original worktree folder to a different checkout', t => {
  const { workspace, other, root } = setup(t)
  const link = join(root, 'checkout')
  symlinkSync(workspace, link, 'junction')
  const boundary = worktreeBoundary(link)
  boundary.check('file')
  unlinkSync(link)
  symlinkSync(other, link, 'junction')
  assert.throws(() => boundary.check('file'), /different location/)
})

if (process.platform === 'win32') test('Windows worktree paths ignore case and reject ambiguous aliases', t => {
  const { workspace } = setup(t)
  worktreeBoundary(workspace).check(join(workspace.toUpperCase(), 'src/index.ts'))
  for (const path of ['C:file', '\\file', 'src/index.ts.', 'NUL.txt', 'file:other', '\\\\.\\C:\\file']) {
    assert.throws(() => worktreeBoundary(workspace).check(path), /worktree/)
  }
})
