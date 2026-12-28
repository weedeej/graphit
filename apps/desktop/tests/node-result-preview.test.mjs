import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

async function openPreview(t) {
  const { outputFiles } = await build({
    bundle: true, write: false, outdir: '.', jsx: 'automatic',
    stdin: {
      resolveDir: fileURLToPath(new URL('../src/', import.meta.url)), loader: 'tsx',
      contents: `
        import { flushSync } from 'react-dom'
        import { createRoot } from 'react-dom/client'
        import './editor.css'
        import { NodeResultPreview } from './node-result-preview'

        const root = createRoot(document.querySelector('section'))
        window.show = ({ projectId, event }) => flushSync(() =>
          root.render(<NodeResultPreview projectId={projectId} event={event} />))
      `,
    },
  })
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<section></section>')
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const preview = page.locator('section')
  const show = (event, projectId = 'site') => page.evaluate(props => window.show(props), { event, projectId })
  const afterPaint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return { page, preview, show, afterPaint }
}

test('a compact formatted preview tracks only the current completed result', async t => {
  const { preview, show } = await openPreview(t)
  const height = () => preview.evaluate(element => element.scrollHeight)

  const output = '**Report** saved to `report.md`.\n\n' + 'Additional detail.\n\n'.repeat(20)
  const done = { nodeId: 'report', status: 'completed', output }
  await show(done)
  assert.equal(await preview.locator('strong').innerText(), 'Report')
  assert.equal(await preview.locator('code').innerText(), 'report.md')
  const compactHeight = await height()
  assert.ok(compactHeight > 0)
  await show({ ...done, output: output + output })
  assert.equal(await height(), compactHeight)

  await show({ ...done, output: '- Draft\n- Review\n- Publish\n- Archive' })
  const bottom = await preview.evaluate(element => element.getBoundingClientRect().bottom)
  const rows = await preview.getByRole('listitem').evaluateAll(items =>
    items.map(item => item.getBoundingClientRect().toJSON()))
  const visibleRows = rows.filter(row => row.height > 0 && row.top < bottom)
  assert.ok(visibleRows.length > 0)
  assert.ok(visibleRows.every(row => row.bottom <= bottom), 'The preview should show whole list items')

  await show(undefined)
  assert.equal(await height(), 0)
  await show(done)
  for (const status of ['running', 'failed', 'stopped']) {
    await show({ ...done, status })
    assert.equal(await height(), 0, status)
  }
  await show({ ...done, output: '  \n' })
  assert.equal(await height(), 0)
  await show({ ...done, output: 'Revised report' })
  assert.equal(await preview.innerText(), 'Revised report')
})

test('project screenshots display only for the current result and fall back to formatted text', async t => {
  const { page, preview, show, afterPaint } = await openPreview(t)
  await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.getContext('2d').fillRect(0, 0, canvas.width, canvas.height)
    window.graphit = {
      async openResultPreview(project, source) {
        if (source === 'broken.jpg') return { kind: 'image', url: 'data:image/jpeg;base64,/9j//9k=' }
        if (project !== 'site' || source !== 'assets/my%20view.png') throw new Error('Unavailable')
        return { kind: 'image', url: canvas.toDataURL() }
      },
    }
  })
  const done = { nodeId: 'design', status: 'completed', output: '**Saved** ![View](<assets/my view.png>)' }
  await show(done)
  const image = preview.locator('img')
  await image.waitFor()
  await image.evaluate(image => image.decode())

  await show(done, 'another-project')
  await image.waitFor({ state: 'hidden' })
  assert.equal(await preview.locator('strong').innerText(), 'Saved')
  assert.match(await preview.innerText(), /View/)
  assert.equal(await preview.getByRole('alert').count(), 0)

  await show({ ...done, output: '**Design** in `layout.svg`' })
  assert.equal(await preview.innerText(), 'Design in layout.svg')
  assert.equal(await preview.locator('iframe, img').count(), 0)

  await show({ ...done, output: '**Draft** `broken.jpg`' })
  await afterPaint()
  assert.equal(await preview.innerText(), 'Draft broken.jpg')
  assert.equal(await image.isVisible(), false)

  await show({ ...done, output: '`broken.jpg` and ' + done.output })
  await image.waitFor()
  await image.evaluate(image => image.decode())
})

test('project and inline interface thumbnails isolate markup, scripts, styles and remote resources', async t => {
  const { page, preview, show } = await openPreview(t)
  const requests = []
  await page.route('https://preview.invalid/**', route => {
    requests.push(route.request().url())
    return route.abort()
  })
  const html = label => `<style>section { display: none }</style><button id="buy">${label}</button>
    <script>document.getElementById('buy').textContent='Executed'</script>
    <img src="https://preview.invalid/tracker.png" onerror="document.getElementById('buy').textContent='Failed'">`
  await page.evaluate(html => {
    window.graphit = {
      async openResultPreview(project, source) {
        if (project !== 'site' || source !== 'shop.html') throw new Error('Unavailable')
        return { kind: 'html', html }
      },
    }
  }, html('Checkout'))

  const done = { nodeId: 'design', status: 'completed' }
  const frame = preview.locator('iframe')
  for (const [output, label] of [
    ['[Shop](shop.html#L5)', 'Checkout'],
    [['~~~html', html('Order'), '~~~'].join('\n'), 'Order'],
  ]) {
    await show({ ...done, output })
    const button = frame.contentFrame().locator('#buy')
    await button.filter({ hasText: label }).waitFor()
    await frame.waitFor()
    assert.equal(await button.innerText(), label)
    assert.equal(await page.locator('#buy').count(), 0)
    assert.deepEqual(requests, [])
  }
  await show({ ...done, status: 'running', output: '[Shop](shop.html#L5)' })
  assert.equal(await frame.count(), 0)
})

test('a late file read cannot restore a thumbnail after the result changes', async t => {
  const { page, preview, show, afterPaint } = await openPreview(t)
  await page.evaluate(() => {
    window.graphit = {
      async openResultPreview() {
        await new Promise(resolve => { window.finishRead = resolve })
        return { kind: 'html', html: '<button>Old design</button>' }
      },
    }
  })
  const done = { nodeId: 'design', status: 'completed', output: 'See `design.html`' }
  await show(done)
  await page.waitForFunction(() => !!window.finishRead)
  await show({ ...done, output: 'Revised design' })
  await page.evaluate(() => window.finishRead())
  await afterPaint()
  assert.equal(await preview.innerText(), 'Revised design')
  assert.equal(await preview.locator('iframe').count(), 0)
})
