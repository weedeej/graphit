// node_modules/.bin/esbuild tests/preview-choices.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import { previewChoices } from '../src/preview-choices'

test('each inline HTML example is a separate choice alongside local UI files', () => {
  const reply = [
    'Original [screen](app/index.htm:14:2)',
    '```html',
    '<button>Save</button>',
    '```',
    '![Screenshot](<app/after edit.png>)',
    '~~~HTML',
    '<img src="decoration.png">',
    '~~~',
  ].join('\n')
  assert.deepEqual(previewChoices(reply), [
    { source: 'app/index.htm' },
    { source: 'HTML 1', html: '<button>Save</button>\n' },
    { source: 'app/after%20edit.png' },
    { source: 'HTML 2', html: '<img src="decoration.png">\n' },
  ])
})

test('a complete HTML reply remains one snapshot including its original whitespace', () => {
  const html = '\n<!doctype html>\r\n<html><body><img src="asset.png"></body></html>'
  assert.deepEqual(previewChoices(html), [{ source: 'HTML 1', html }])
})

test('local paths include Markdown references, code paths and screenshots without duplicate file choices', () => {
  const reply = [
    '[index.png][view] and `./src/setup.html`',
    'Screenshots in `D:\\work\\my design.jpg`, "test output.jpeg" and screens/home.WEBP.',
    '',
    '[view]: src/setup.html#L9',
  ].join('\n')
  assert.deepEqual(previewChoices(reply), [
    { source: 'src/setup.html' },
    { source: 'D:\\work\\my design.jpg' },
    { source: 'test output.jpeg' },
    { source: 'screens/home.WEBP' },
  ])
})

test('external links, labels, parent paths and unrelated code do not offer a UI preview', () => {
  const reply = [
    '[page.html](https://example.org/demo.html) ![image.png](//server/image.png)',
    'https://example.org/screenshot.jpg `file:///site.htm` [test](%2e%2e/secret.png) `../page.html`',
    'See [component](src/App.tsx), [site.html](file:///site.html), .jpg and .png.',
    '```js',
    'const path = "test.png"',
    '```',
    '```html',
    '',
    '```',
  ].join('\n')
  assert.deepEqual(previewChoices(reply), [])
})
