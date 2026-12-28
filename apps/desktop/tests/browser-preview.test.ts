// node_modules/.bin/esbuild tests/browser-preview.test.ts --bundle --platform=node --external:electron | node
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { BrowserPreviews } from '../src/browser-preview'

function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-preview-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const folder = join(root, 'project')
  const previews = new BrowserPreviews(() => {})
  function write(path: string, contents: string) {
    const file = join(folder, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, contents)
    return file
  }
  const html = '<!doctype html><link rel="stylesheet" href="app.css"><script type="module" src="app.mjs"></script>'
  const source = 'preview/site%20demo.html'
  write('preview/site demo.html', html)
  const read = (url: string, path = '') => previews.respond(new Request(new URL(path, url)))
  return { previews, folder, write, read, html, source }
}

test('a live preview serves the opened revision and resolves local browser assets with correct types', async t => {
  const { previews, folder, write, read, source, html } = setup(t)
  const { url } = await previews.open(folder, source)
  write('preview/site demo.html', 'updated')
  assert.equal(await (await read(url)).text(), html)
  const initiatorOrigin = url.slice(0, url.indexOf('/preview/'))
  for (const [file, reference, resourceType, type] of [
    ['preview/app.css', 'app.css?v=2', 'stylesheet', 'text/css'],
    ['preview/app.mjs', './app.mjs', 'script', 'text/javascript'],
    ['assets/tool.js', '../assets/tool.js', 'script', 'text/javascript'],
    ['fonts/ui.woff2', '/fonts/ui.woff2', 'font', 'font/woff2'],
    ['logo mark.svg', '/logo%20mark.svg', 'image', 'image/svg+xml'],
  ] as const) {
    write(file, file)
    const asset = new URL(reference, url).href
    assert.ok(previews.allows({ url: asset, resourceType, initiatorOrigin }))
    const response = await read(asset)
    assert.equal(response.headers.get('content-type'), type)
    assert.equal(await response.text(), file)
  }
})

test('automatic thumbnails can load visual assets but cannot request scripts, media or another navigation', async t => {
  const { previews, folder, write, read, source } = setup(t)
  const { url } = await previews.open(folder, source, { mode: 'thumbnail' })
  const initiatorOrigin = url.slice(0, url.indexOf('/preview/'))
  for (const file of ['app.css', 'icon.svg', 'ui.woff2', 'app.mjs', 'clip.mp4']) write('preview/' + file, file)
  for (const file of ['app.css', 'icon.svg', 'ui.woff2']) assert.equal(await (await read(url, file)).text(), file)
  for (const file of ['app.mjs', 'clip.mp4']) assert.equal((await read(url, file)).ok, false)
  assert.equal(previews.allows({ url, resourceType: 'subFrame', initiatorOrigin }), false)
  assert.equal(previews.canInspect(initiatorOrigin), false)
  previews.close(url)
  assert.equal((await read(url, 'app.css')).ok, false)
})

test('project assets cannot be used for arbitrary reads or cross-preview requests', async t => {
  const { previews, folder, write, read, source } = setup(t)
  const { url } = await previews.open(folder, source)
  const other = await previews.open(folder, source)
  const initiatorOrigin = url.slice(0, url.indexOf('/preview/'))
  write('preview/app.js', 'app')
  const script = new URL('app.js', url).href
  for (const resourceType of ['xhr', 'image', 'mainFrame', 'subFrame'] as const) {
    assert.equal(previews.allows({ url: script, resourceType, initiatorOrigin }), false)
  }
  for (const href of [new URL('app.js', other.url).href, 'file:///secret.js', 'https://preview.invalid/app.js']) {
    assert.equal(previews.allows({ url: href, resourceType: 'script', initiatorOrigin }), false)
  }
  const outside = write('../outside/a.js', 'outside')
  symlinkSync(dirname(outside), join(folder, 'preview', 'alias'), 'junction')
  linkSync(outside, join(folder, 'preview', 'linked.js'))
  for (const file of ['.env', '.git/info.js', 'preview/credentials.js', 'preview/private/app.js',
    'preview/accounts.json', 'another-project/app.js', 'server.js', 'preview/other.html']) {
    write(file, 'private')
    assert.equal((await read(url, '/' + file)).ok, false, file)
  }
  for (const file of ['alias/a.js', 'linked.js', '..%2F..%2Foutside%2Fa.js', '%5C%5Cserver%5Ca.js',
    'app.js%3Asecret.js', '%63redentials.js']) {
    assert.equal((await read(url, file)).ok, false, file)
  }
})

test('inline replies are self-contained and closing or reloading revokes document and asset access', async t => {
  const { previews, folder, write, read, source, html } = setup(t)
  write('preview/app.css', 'body{}')
  const file = await previews.open(folder, source)
  const inline = await previews.open(folder, 'HTML 1', { html })
  assert.equal((await read(inline.url, '/preview/app.css')).ok, false)
  previews.close(file.url)
  assert.equal((await read(file.url)).ok, false)
  assert.equal((await read(file.url, 'app.css')).ok, false)
  assert.equal(await (await read(inline.url)).text(), html)
  previews.clear()
  assert.equal((await read(inline.url)).ok, false)
})
