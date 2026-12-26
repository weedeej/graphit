// node_modules/.bin/esbuild tests/result-source.test.ts --bundle --platform=node --external:electron | node
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { openResultPreview, openResultSource } from '../src/result-source'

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

test('UI preview reads the selected local HTML revision without changing the source view', async t => {
  const { folder, read } = setup(t)
  const file = join(folder, 'src', 'my UI.HTML')
  const html = '<style>button{color:navy}</style><button>選択</button>'
  writeFileSync(file, html)
  assert.deepEqual(await openResultPreview(folder, 'src/my%20UI.HTML#L1'), { kind: 'html', html })
  assert.deepEqual(await read(file + ':1'), { path: join('src', 'my UI.HTML'), text: html, line: 1 })
  const updated = '<button>Save</button>'
  writeFileSync(file, updated)
  writeFileSync(join(folder, 'result.htm'), updated)
  for (const target of [file, 'result.htm']) {
    assert.deepEqual(await openResultPreview(folder, target), { kind: 'html', html: updated })
  }
})

// Solid red screenshot fixtures.
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg=='
const jpeg = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMQD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAACAAIDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAFF/f//Z'
const webp = 'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAgA0JaACdLoB+AADsAD+8Oj3/yC5YXXI1/8gP+QH/ID/+PIAAAA='

test('UI preview returns static screenshot bytes as a data URL without launching the file', async t => {
  const { folder, opened, read } = setup(t)
  for (const [extension, type, image] of [
    ['png', 'png', png], ['JPG', 'jpeg', jpeg], ['jpeg', 'jpeg', jpeg], ['webp', 'webp', webp],
  ]) {
    const file = 'screenshot.' + extension
    writeFileSync(join(folder, file), Buffer.from(image, 'base64'))
    assert.deepEqual(await openResultPreview(folder, file), { kind: 'image', url: `data:image/${type};base64,${image}` })
    await assert.rejects(read(file), /text file/)
  }
  assert.deepEqual(opened, [])
})

test('UI preview refuses web, network, linked and outside-project references', async t => {
  const { root, folder } = setup(t)
  const outside = join(root, 'outside')
  mkdirSync(outside)
  const file = join(outside, 'private.html')
  writeFileSync(file, '<button>Private</button>')
  symlinkSync(outside, join(folder, 'alias'), 'junction')
  linkSync(file, join(folder, 'copy.html'))
  for (const target of [file, '../outside/private.html', '%2E%2E%2Foutside%2Fprivate.html',
    'alias/private.html', 'copy.html', '//server/share/a.html', '%5C%5Cserver%5Cshare%5Ca.html',
    'https://example.org/a.html', 'http://example.org/a.png', 'file:///a.html', 'data:text/html,a.html']) {
    await assert.rejects(openResultPreview(folder, target), /preview/)
  }
})

test('UI preview refuses invalid text, unsupported formats and mislabeled or animated images', async t => {
  const { folder } = setup(t)
  writeFileSync(join(folder, 'empty.html'), ' ')
  writeFileSync(join(folder, 'binary.html'), Buffer.from([0]))
  writeFileSync(join(folder, 'invalid.htm'), Buffer.from([255]))
  writeFileSync(join(folder, 'code.ts'), '<button>Open</button>')
  writeFileSync(join(folder, 'image.svg'), '<svg/>')
  writeFileSync(join(folder, 'fake.png'), '<html></html>')
  writeFileSync(join(folder, 'fake.jpeg'), Buffer.from(png, 'base64'))
  writeFileSync(join(folder, 'fake.webp'), Buffer.from(jpeg, 'base64'))
  writeFileSync(join(folder, 'animated.png'), Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAACGFjVEz/////AAAAAWSX0BAAAAAaZmNUTAAAAAAAAAACAAAAAgAAAAAAAAAAAAEAAQAA5AEz4QAAABBJREFUeJxj+MvAAEQMEAoAH64D9fYYKlkAAAAaZmNUTAAAAAEAAAACAAAAAgAAAAAAAAAAAAEAAQAAf3LZNQAAABNmZEFUAAAAAnicY2Bg+AdGYAoAF94D+TuTGfYAAAAASUVORK5CYII=', 'base64'))
  writeFileSync(join(folder, 'animated.webp'), Buffer.from(
    'UklGRsAAAABXRUJQVlA4WAoAAAACAAAAAQAAAQAAQU5JTQYAAAD/////AABBTk1GSAAAAAAAAAAAAAEAAAEAAOgDAAJWUDggMAAAANABAJ0BKgIAAgACADQloAJ0ugH4AAOwAP7w6Pf/ILlhdcjX/yA/5Af8gP/48gAAAEFOTUZEAAAAAAAAAAAAAQAAAQAA6AMAAFZQOCAsAAAAlAEAnQEqAgACAAAANCWgAnS6AAOYAP75k2//kB//kB//kB//ID/iF3sgMAA=', 'base64'))
  for (const target of [null, {}, '', 'missing.htm', 'empty.html', 'binary.html', 'invalid.htm', 'code.ts',
    'image.svg', 'fake.png', 'fake.jpeg', 'fake.webp', 'animated.png', 'animated.webp']) {
    await assert.rejects(openResultPreview(folder, target), /preview/)
  }
})
