// After npm run build, run node tests/run-rejection.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

async function editor(t) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await installCanvas(page, {
    title: 'Notes',
    nodes: [
      { id: 'draft', title: 'Draft', instruction: 'Write notes.', x: 0, y: 0 },
      { id: 'review', title: 'Review', instruction: 'Review notes.', x: 414, y: 0 },
    ],
    edges: [{ source: 'draft', target: 'review' }],
  })
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  const button = name => page.getByRole('button', { name, exact: true })
  await button('Run').waitFor()
  return { page, button }
}

test('a rejected run recovers committed results even when progress has not arrived', async t => {
  const { page, button } = await editor(t)
  await page.evaluate(() => {
    window.graphit.run = async (graph, id, mode) => {
      if (mode === 'resume') {
        window.resumed = true
        return
      }
      const saved = structuredClone(await window.graphit.load())
      const canvas = saved.canvases.find(item => item.id === id)
      canvas.run = { dispatchId: 'interrupted', graph }
      canvas.progress = [
        { nodeId: 'draft', status: 'completed', output: 'Saved notes' },
        { nodeId: 'review', status: 'running' },
      ]
      canvas.usageAttempts = [{ attemptId: 'written', nodeId: 'draft', status: 'completed' }]
      window.graphit.load = async () => saved
      throw new Error('Checkpoint write failed')
    }
  })
  await button('Run').click()
  await page.getByRole('alert').filter({ hasText: 'Checkpoint write failed' }).waitFor()
  await button('Review').click()
  await page.getByRole('heading', { name: /Stopped/ }).waitFor()
  await button('Draft').click()
  await page.getByRole('group', { name: 'Result', exact: true }).getByText('Saved notes', { exact: true }).waitFor()
  await button('Resume').click()
  assert.equal(await page.evaluate(() => window.resumed), true)
})

test('a failure before dispatch keeps unsaved canvas edits', async t => {
  const { page, button } = await editor(t)
  await page.evaluate(() => {
    window.graphit.save = async () => { throw new Error('Write failed') }
    window.graphit.run = async () => { throw new Error('Project folder unavailable') }
  })
  const title = page.getByRole('textbox', { name: 'Canvas title' })
  await title.fill('Unsaved notes')
  await page.getByRole('alert').filter({ hasText: 'Write failed' }).waitFor()
  await button('Run').click()
  await page.getByRole('alert').filter({ hasText: 'Project folder unavailable' }).waitFor()
  assert.equal(await title.inputValue(), 'Unsaved notes')
})
