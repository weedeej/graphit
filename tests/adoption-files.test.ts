// node_modules/.bin/esbuild tests/adoption-files.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import fs, {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { adoptionFile, applyAdoptionFiles, type AdoptionEdit } from '../src/adoption-files'

function fixture(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-adoption-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'checkout')
  mkdirSync(root)
  writeFileSync(join(root, 'one'), 'local\r\n')
  writeFileSync(join(root, 'two'), '')
  const edit = (path: string, next?: string): AdoptionEdit => ({ path, before: adoptionFile(root, path), next })
  return { dir, root, edit }
}

test('preview leaves no folders or edits and apply installs only the reviewed files', t => {
  const { root, edit } = fixture(t)
  const edits = [edit('one', 'new\r\n'), edit('two'), edit('new/sub/a', ''), edit('new/b', 'no newline')]
  assert.deepEqual(readdirSync(root).sort(), ['one', 'two'])
  assert.equal(readFileSync(join(root, 'one'), 'utf8'), 'local\r\n')
  writeFileSync(join(root, 'other'), 'unrelated')
  applyAdoptionFiles(root, edits)
  assert.deepEqual(readdirSync(root).sort(), ['new', 'one', 'other'])
  assert.equal(readFileSync(join(root, 'one'), 'utf8'), 'new\r\n')
  assert.equal(readFileSync(join(root, 'new/sub/a'), 'utf8'), '')
  assert.equal(readFileSync(join(root, 'new/b'), 'utf8'), 'no newline')
  assert.equal(readFileSync(join(root, 'other'), 'utf8'), 'unrelated')
})

test('stale edits, same-byte file replacements and new parent folders block the entire batch', t => {
  const { root, edit } = fixture(t)
  const edits = [edit('two', 'change'), edit('new/file', 'new'), edit('one')]
  const one = join(root, 'one')
  renameSync(one, join(root, 'old'))
  writeFileSync(one, 'local\r\n')
  assert.throws(() => applyAdoptionFiles(root, edits), /changed/)
  assert.equal(existsSync(join(root, 'new')), false)
  const fresh = edit('one')
  mkdirSync(join(root, 'new'))
  assert.throws(() => applyAdoptionFiles(root, [edits[0], edits[1], fresh]), /changed/)
  assert.equal(existsSync(join(root, 'new/file')), false)
  writeFileSync(one, 'mine')
  assert.throws(() => applyAdoptionFiles(root, [edits[0], fresh]), /changed/)
  assert.equal(readFileSync(one, 'utf8'), 'mine')
  assert.equal(readFileSync(join(root, 'two'), 'utf8'), '')
})

test('parent and leaf aliases, links, nested checkouts and unsafe paths cannot redirect edits', t => {
  const { dir, root, edit } = fixture(t)
  const outside = join(dir, 'outside')
  mkdirSync(outside)
  const target = join(outside, 'target')
  writeFileSync(target, 'keep')
  const edits = [edit('one', 'adopt'), edit('redirect/target', 'changed')]
  symlinkSync(outside, join(root, 'redirect'), 'junction')
  assert.throws(() => applyAdoptionFiles(root, edits))
  assert.equal(readFileSync(target, 'utf8'), 'keep')
  assert.equal(readFileSync(join(root, 'one'), 'utf8'), 'local\r\n')
  linkSync(target, join(root, 'alias'))
  mkdirSync(join(root, 'nested'))
  writeFileSync(join(root, 'nested/.git'), 'gitdir: elsewhere')
  mkdirSync(join(root, 'bare/objects'), { recursive: true })
  mkdirSync(join(root, 'bare/refs'))
  writeFileSync(join(root, 'bare/HEAD'), 'ref: refs/heads/main\n')
  for (const path of ['../outside/target', '/outside', 'a/../../outside', '..\\outside\\target',
    '.Git/config', 'a/.git/hooks', 'nested/path', 'bare/config', 'alias', 'one/child', 'nested', 'redirect/target']) {
    assert.throws(() => adoptionFile(root, path), /regular files/)
  }
  if (process.platform === 'win32') {
    for (const path of ['CONOUT$', 'CONIN$.txt', 'dir/NUL .txt', 'COM¹', 'aux ', 'lpt0', 'git~1/hooks', 'one:stream', 'ONE']) {
      assert.throws(() => adoptionFile(root, path), /regular files/)
    }
  }
  for (const paths of [['a', 'a'], ['a', 'A'], ['dir/file', 'dir'], ['dir', 'dir/file'], ['D/a', 'd/b']]) {
    assert.throws(() => applyAdoptionFiles(root, paths.map(path => edit(path, 'new'))), /conflict/)
  }
  assert.equal(existsSync(join(root, 'dir')), false)
})

test('a concurrent creation during install survives and earlier edits are rolled back', t => {
  const { root, edit } = fixture(t)
  const edits = [edit('one', 'new'), edit('two'), edit('new/sub/file', 'added'), edit('last', 'added')]
  // Model a competing writer winning the exclusive create at the filesystem boundary.
  const link = fs.linkSync
  t.mock.method(fs, 'linkSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === join(root, 'last')) writeFileSync(to, 'mine', { flag: 'wx' })
    return link(from, to)
  })
  assert.throws(() => applyAdoptionFiles(root, edits))
  assert.deepEqual(readdirSync(root).sort(), ['last', 'one', 'two'])
  assert.equal(readFileSync(join(root, 'one'), 'utf8'), 'local\r\n')
  assert.equal(readFileSync(join(root, 'two'), 'utf8'), '')
  assert.equal(readFileSync(join(root, 'last'), 'utf8'), 'mine')
})

test('a competing save at an existing path keeps both versions accessible', t => {
  const { root, edit } = fixture(t)
  const target = join(root, 'one')
  const link = fs.linkSync
  t.mock.method(fs, 'linkSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === target && !existsSync(target)) writeFileSync(target, 'mine', { flag: 'wx' })
    return link(from, to)
  })
  assert.throws(() => applyAdoptionFiles(root, [edit('one', 'adopt')]), (error: Error) => {
    const recovery = readdirSync(root, { withFileTypes: true }).find(entry => entry.isDirectory())
    assert.ok(recovery)
    const folder = join(root, recovery.name)
    assert.ok(error.message.includes(folder))
    assert.ok(readdirSync(folder).some(file => readFileSync(join(folder, file), 'utf8') === 'local\r\n'))
    return true
  })
  assert.equal(readFileSync(target, 'utf8'), 'mine')
})

test('after successful adoption every original that could not be removed is reported for recovery', t => {
  const { root, edit } = fixture(t)
  writeFileSync(join(root, 'free'), 'old')
  const edits = [edit('free', 'new'), edit('one', 'new'), edit('two', 'new')]
  const locked = ['one', 'two'].map(file => fs.statSync(join(root, file), { bigint: true }).ino)
  const unlink = fs.unlinkSync
  t.mock.method(fs, 'unlinkSync', (path: fs.PathLike) => {
    if (locked.includes(fs.statSync(path, { bigint: true }).ino)) throw new Error('in use')
    unlink(path)
  })
  assert.throws(() => applyAdoptionFiles(root, edits), (error: Error) => {
    assert.match(error.message, /changes were applied/i)
    const folders = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory())
    assert.equal(folders.length, locked.length)
    for (const folder of folders) assert.ok(error.message.includes(join(root, folder.name)))
    return true
  })
  for (const { path } of edits) assert.equal(readFileSync(join(root, path), 'utf8'), 'new')
})
