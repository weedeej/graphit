import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

test('a compact formatted preview tracks only the current completed result', async t => {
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
        window.show = event => flushSync(() => root.render(<NodeResultPreview event={event} />))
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
  const show = event => page.evaluate(event => window.show(event), event)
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
