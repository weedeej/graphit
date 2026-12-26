// node_modules/.bin/esbuild tests/write-scope.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { checkWritePath, resolveWriteScope, scopesOverlap } from '../src/write-scope'

function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-scope-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'app')
  const other = join(root, 'other')
  mkdirSync(workspace)
  mkdirSync(other)
  return { workspace, other, scope: (...paths: string[]) => resolveWriteScope(workspace, paths) }
}

test('undeclared work has no known conflicts, while a no-write declaration rejects any reported write', t => {
  const { workspace, scope } = setup(t)
  const unknown = resolveWriteScope(workspace, undefined)
  const none = scope()
  assert.equal(unknown, undefined)
  assert.deepEqual(none, [])
  assert.equal(scopesOverlap(unknown, scope('.')), false)
  assert.equal(scopesOverlap(scope('.'), none), false)
  checkWritePath(workspace, unknown, 'foo.ts')
  assert.throws(() => checkWritePath(workspace, none, 'foo.ts'), /write scope.*foo\.ts/)
})

test('literal roots include descendants of new paths, but not siblings or similar names', t => {
  const { workspace, other, scope } = setup(t)
  const allowed = scope('src/page.ts', 'docs/', join(other, 'shared'))
  assert.equal(scopesOverlap(allowed, scope('src')), true)
  assert.equal(scopesOverlap(scope('docs/new/chapter'), allowed), true)
  assert.equal(scopesOverlap(allowed, scope(join(other, 'shared', 'lib'))), true)
  assert.equal(scopesOverlap(allowed, scope('src/page.tsx', 'src/other.ts', 'docs-old')), false)
  assert.equal(scopesOverlap(scope('docs'), scope(join(other, 'docs'))), false)
  for (const path of ['./src/page.ts', 'docs/new/file', join(other, 'shared', 'index')]) {
    checkWritePath(workspace, allowed, path)
  }
  for (const path of ['src', 'docs/../src/other.ts', 'docs-old/page', join(other, 'private')]) {
    assert.throws(() => checkWritePath(workspace, allowed, path), /write scope/)
  }
})

test('invalid paths fail both before dispatch and when reported, even with a project-wide scope', t => {
  const { workspace, scope } = setup(t)
  writeFileSync(join(workspace, 'entry'), '')
  const all = scope('.')
  for (const path of ['', ' ', 'src/*.ts', 'a?b', 'a\0b', '../other', 'src/../../other', 'entry/file']) {
    assert.throws(() => scope(path), /write scope/)
    assert.throws(() => checkWritePath(workspace, all, path), /write scope/)
  }
})

test('aliases of existing parents conflict even for missing leaves, and retargeting cannot expand a scope', t => {
  const { workspace, other, scope } = setup(t)
  const source = join(workspace, 'src')
  const link = join(workspace, 'alias')
  mkdirSync(source)
  symlinkSync(source, link, 'junction')
  const allowed = scope('alias/new')
  assert.equal(scopesOverlap(allowed, scope('src/new/file')), true)
  checkWritePath(workspace, allowed, 'src/new/file')
  unlinkSync(link)
  symlinkSync(other, link, 'junction')
  assert.throws(() => scope('alias/new'), /write scope/)
  assert.throws(() => checkWritePath(workspace, allowed, join(link, 'new', 'file')), /write scope/)
  assert.throws(() => checkWritePath(workspace, scope('.'), 'alias/file'), /write scope/)
  assert.equal(scopesOverlap(scope(join(link, 'new')), scope(join(other, 'new'))), true)
  unlinkSync(link)
  symlinkSync(join(workspace, 'gone'), link, 'junction')
  assert.throws(() => scope('alias/new'), /write scope/)
})

if (process.platform === 'win32') test('Windows paths compare without case or separator differences and reject ambiguous aliases', t => {
  const { workspace, scope } = setup(t)
  const allowed = scope('Src/Index.ts')
  assert.equal(scopesOverlap(allowed, scope('src\\INDEX.ts')), true)
  checkWritePath(workspace, allowed, 'src\\index.ts')
  for (const path of ['C:file', '\\file', 'src/index.ts.', 'NUL.txt', 'file:other', '\\\\.\\C:\\file']) {
    assert.throws(() => scope(path), /write scope/)
  }
})
