// node_modules/.bin/esbuild tests/result-source.test.ts --bundle --platform=node --external:electron | node
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { openResultSource } from '../src/result-source'

function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-source-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const folder = join(root, 'app')
  mkdirSync(join(folder, 'src'), { recursive: true })
  const opened: string[] = []
  const read = (target: unknown) => openResultSource(folder, target, async href => { opened.push(href) })
  return { root, folder, opened, read }
}

test('source references preview the selected project file and preserve the referenced line', async t => {
  const { folder, read, opened } = setup(t)
  const path = join('src', 'my code.ts')
  const file = join(folder, path)
  const text = 'export const heading = "文"\r\nconst sample = "<img src=test>"\r\n'
  writeFileSync(file, text)
  const targets = ['src/my%20code.ts#L2-L3', './src/my code.ts:2:1', file + ':2']
  if (process.platform === 'win32') {
    targets.push('/' + file.replaceAll('\\', '/') + '#L2', file.replaceAll('\\', '%5C') + ':2')
  }
  for (const target of targets) assert.deepEqual(await read(target), { path, text, line: 2 })
  writeFileSync(join(folder, 'example.cmd'), 'echo hello')
  assert.equal((await read('example.cmd'))?.text, 'echo hello')
  assert.deepEqual(opened, [])
})

test('source previews refuse files outside the project, including aliases and encoded paths', async t => {
  const { root, folder, opened, read } = setup(t)
  const other = join(root, 'app-backup')
  mkdirSync(other)
  const privateFile = join(other, 'private.txt')
  writeFileSync(privateFile, 'private')
  symlinkSync(other, join(folder, 'alias'), 'junction')
  linkSync(privateFile, join(folder, 'copy.txt'))
  for (const target of [privateFile, '../app-backup/private.txt', '%2E%2E%2Fapp-backup%2Fprivate.txt',
    'alias/private.txt', 'copy.txt', '//server/share', '\\\\server\\share', '%5C%5Cserver%5Cshare',
    '\\\\.\\pipe\\graphit', 'sample.ts:stream', 'NUL.txt']) {
    await assert.rejects(read(target), /project/)
  }
  assert.deepEqual(opened, [])
})

test('unavailable and non-text sources fail without handing them to another application', async t => {
  const { folder, read, opened } = setup(t)
  writeFileSync(join(folder, 'binary'), Buffer.from([0, 1]))
  writeFileSync(join(folder, 'invalid'), Buffer.from([255]))
  for (const target of [null, [], {}, '', 'src', 'missing.ts', 'binary', 'invalid']) {
    await assert.rejects(read(target), /source/)
  }
  assert.deepEqual(opened, [])
})

test('only explicit HTTP and HTTPS links without credentials can open in a browser', async t => {
  const { read, opened } = setup(t)
  for (const target of ['javascript:alert(1)', 'file:///app/src/ok.ts', 'vscode://file/example',
    'data:text/html,example', 'https://user:pass@example.org', 'http:///example.org',
    'https:\\\\example.org', 'http://', 'https://ex\nample.org']) {
    await assert.rejects(read(target), /source/)
  }
  assert.deepEqual(opened, [])
  assert.equal(await read('https://EXAMPLE.org/docs?q=one%20two#L2'), null)
  assert.equal(await read('http://example.org'), null)
  assert.deepEqual(opened, ['https://example.org/docs?q=one%20two#L2', 'http://example.org/'])
})
