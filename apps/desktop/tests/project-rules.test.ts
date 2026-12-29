// node_modules/.bin/esbuild apps/desktop/tests/project-rules.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { projectRules } from '../src/project-rules'

function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-rules-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'graphit')
  const other = join(root, 'other')
  mkdirSync(source)
  mkdirSync(other)
  function write(folder: string, text: string, name = 'AGENTS.md') {
    const path = join(folder, name)
    writeFileSync(path, text)
    return { path, text }
  }
  return { root, source, other, write, read: (folder: string) => projectRules(folder, source) }
}

test('project rules follow the nearest Git root through the selected folder, respecting overrides', async t => {
  const { root, other, write, read } = setup(t)
  mkdirSync(join(root, '.git'))
  write(root, 'Outer repository')
  write(other, 'gitdir: ../.git/worktrees/other', '.git')
  const branch = join(other, 'packages')
  const folder = join(branch, 'app')
  mkdirSync(join(folder, 'child'), { recursive: true })
  const base = write(other, 'Repository rules\r\n')
  write(branch, 'Superseded')
  const override = write(branch, 'Package rules', 'AGENTS.override.md')
  const local = write(folder, 'App rules')
  write(join(folder, 'child'), 'Child rules')
  assert.deepEqual(await read(folder), [base, override, local])
})

test('outside Git only current local rules appear and links in the text are left alone', async t => {
  const { root, other, write, read } = setup(t)
  write(root, 'Unrelated instructions')
  write(other, '  ')
  assert.deepEqual(await read(other), [])
  const local = write(other, 'Read [instructions](../AGENTS.md).')
  assert.deepEqual(await read(other), [local])
})

test('only the Graphit checkout and desktop workspace include the shared planning guidance', async t => {
  const { root, source, other, write, read } = setup(t)
  const shared = join(root, 'graphit-workspace')
  const desktop = join(source, 'apps', 'desktop')
  mkdirSync(join(source, '.git'))
  mkdirSync(desktop, { recursive: true })
  mkdirSync(shared)
  const guidance = write(shared, 'Shared project rules')
  const local = write(source, 'Monorepo rules')
  const app = write(desktop, 'Desktop rules')
  const unrelated = write(other, 'Other project rules')
  assert.deepEqual(await read(source), [local, guidance])
  assert.deepEqual(await read(desktop), [local, app, guidance])
  assert.deepEqual(await read(shared), [guidance])
  assert.deepEqual(await read(other), [unrelated])
})

test('a standalone checkout works without the planning workspace or its instructions', async t => {
  const { root, source, write, read } = setup(t)
  const local = write(source, 'Monorepo rules')
  assert.deepEqual(await read(source), [local])
  mkdirSync(join(root, 'graphit-workspace'))
  assert.deepEqual(await read(source), [local])
})

test('a distributed app only shares planning rules with its original checkout', async t => {
  const { root, source, other, write } = setup(t)
  const checkout = {
    name: 'graphit',
    id: createHash('sha256').update(process.platform === 'win32' ? source.toLowerCase() : source).digest('hex'),
  }
  const copy = join(other, 'graphit')
  for (const path of [source, copy]) {
    mkdirSync(join(path, 'apps', 'desktop'), { recursive: true })
    mkdirSync(join(path, '.git'))
  }
  const workspace = join(root, 'graphit-workspace')
  const unrelated = join(other, 'graphit-workspace')
  mkdirSync(workspace)
  mkdirSync(unrelated)
  const original = write(source, 'Original rules')
  const planning = write(workspace, 'Shared rules')
  const local = write(copy, 'Project rules')
  write(unrelated, 'Unrelated workspace')
  for (const suffix of ['', 'apps/desktop']) {
    assert.deepEqual(await projectRules(join(source, suffix), checkout), [original, planning])
    assert.deepEqual(await projectRules(join(copy, suffix), checkout), [local])
  }
})

test('rules never preview hard-linked files or follow a redirected shared folder', async t => {
  const { root, source, other, write, read } = setup(t)
  const privateFile = write(root, 'Private', 'private.txt')
  linkSync(privateFile.path, join(other, 'AGENTS.md'))
  await assert.rejects(read(other), /Could not read project rules/)
  const target = join(root, 'target')
  mkdirSync(target)
  write(target, 'Unrelated rules')
  symlinkSync(target, join(root, 'graphit-workspace'), 'junction')
  await assert.rejects(read(source), /Could not read project rules/)
})

test('shared Graphit instructions cannot redirect to a hard-linked file', async t => {
  const { root, source, write, read } = setup(t)
  const shared = join(root, 'graphit-workspace')
  mkdirSync(shared)
  const privateFile = write(root, 'Private', 'private.txt')
  linkSync(privateFile.path, join(shared, 'AGENTS.md'))
  await assert.rejects(read(source), /Could not read project rules/)
})
