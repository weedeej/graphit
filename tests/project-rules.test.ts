// node_modules/.bin/esbuild tests/project-rules.test.ts --bundle --platform=node --external:electron | node
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { projectRules } from '../src/project-rules'

function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-rules-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'graphit-prototype')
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

test('only the prototype checkout includes the additional shared Graphit guidance', async t => {
  const { root, source, other, write, read } = setup(t)
  const shared = join(root, 'graphit')
  mkdirSync(shared)
  const guidance = write(shared, 'Shared project rules')
  const local = write(source, 'Prototype rules')
  const unrelated = write(other, 'Other project rules')
  assert.deepEqual(await read(source), [local, guidance])
  assert.deepEqual(await read(other), [unrelated])
})

test('rules never preview hard-linked files or follow a redirected shared folder', async t => {
  const { root, source, other, write, read } = setup(t)
  const privateFile = write(root, 'Private', 'private.txt')
  linkSync(privateFile.path, join(other, 'AGENTS.md'))
  await assert.rejects(read(other), /Could not read project rules/)
  const target = join(root, 'target')
  mkdirSync(target)
  write(target, 'Unrelated rules')
  symlinkSync(target, join(root, 'graphit'), 'junction')
  await assert.rejects(read(source), /Could not read project rules/)
})
