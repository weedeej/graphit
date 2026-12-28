// Run node tests/legacy-canvas-ui.test.mjs with GRAPHIT_TEST_DIST pointing to the renderer.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test, { after, before } from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

let browser
before(async () => {
  browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
})
after(() => browser?.close())

async function editor(t, running = false) {
  const page = await browser.newPage()
  t.after(() => page.close())
  const need = { kind: 'runtime', target: 'preview', producerIds: ['draft'], reason: 'Exercise the preview.' }
  await installCanvas(page, {
    title: 'Release',
    nodes: [
      { id: 'draft', title: 'Draft', instruction: 'Write the notes.', restartApp: true, x: 0, y: 0 },
      { id: 'review', title: 'Review', instruction: 'Review the notes.', needs: [need], x: 414, y: 0 },
    ],
    edges: [{ source: 'draft', target: 'review' }],
  })
  await page.addInitScript(({ running, need }) => {
    window.graphit.connect = async () => {
      const session = await window.graphit.load()
      const canvas = session.canvases[0]
      const canvasId = canvas.id
      const dispatchId = 'dispatch'
      canvas.progress = [{ nodeId: 'draft', status: 'completed', output: 'Saved work' }]
      if (!running) canvas.progress.push({ nodeId: 'review', status: 'completed', output: 'Reviewed.' })
      canvas.run = {
        canvasId, dispatchId, graph: canvas.graph, status: running ? 'running' : 'interrupted',
        nodes: [
          { nodeId: 'draft', status: 'completed', attemptIds: ['attempt'] },
          { nodeId: 'review', status: running ? 'waiting' : 'completed', attemptIds: [] },
        ],
        appRestarts: [{ nodeId: 'draft', source: 'manual', state: running ? 'pending' : 'failed' }],
        buildDecisions: running ? [{ childId: 'review', need, state: 'anticipated', reason: 'Preview is not loaded.' }] : [],
      }
      if (running) session.live = { runs: [{ canvasId, dispatchId, stopping: false }], prompts: [], steers: [], chats: [] }
      return session
    }
    window.graphit.onChatProgress = () => () => {}
    window.graphit.sendChat = () => new Promise(resolve => { window.reply = resolve })
    window.graphit.closeChat = async () => {}
  }, { running, need })
  await page.goto(pathToFileURL(resolve(process.env.GRAPHIT_TEST_DIST || 'dist', 'index.html')).href)
  return { page, button: name => page.getByRole('button', { name, exact: true }) }
}

async function noDesktopControls(scope) {
  assert.equal(await scope.getByRole('checkbox', { name: /Restart Graphit/i }).count(), 0)
  assert.equal(await scope.getByRole('img', { name: /Graphit restart/i }).count(), 0)
}

test('old desktop flags leave saved results and Retry available without a spurious Resume', async t => {
  const { page, button } = await editor(t)
  await button('Draft').press('Enter')
  const inspector = page.getByRole('complementary', { name: 'Node' })
  await inspector.getByRole('group', { name: 'Result' }).getByText('Saved work', { exact: true }).waitFor()
  assert.ok(await button('Retry node').isEnabled())
  assert.ok(await button('Run').isVisible())
  assert.equal(await button('Resume').count(), 0)
  assert.doesNotMatch(await button('Draft').getAttribute('aria-description') ?? '', /Graphit restart/i)
  await noDesktopControls(page)
})

test('a worker runtime dependency remains visible without any desktop indicators', async t => {
  const { page, button } = await editor(t, true)
  await button('Stop').waitFor()
  await page.getByRole('img', { name: 'Restart anticipated for Review' }).waitFor()
  await button('Draft').click()
  await page.getByRole('complementary', { name: 'Node' }).waitFor()
  await noDesktopControls(page)
})

test('Quick Chat can minimize, send and close without desktop controls', async t => {
  const { page, button } = await editor(t)
  const name = 'Quick Chat for Example'
  const chat = page.getByRole('region', { name })
  const input = chat.getByRole('textbox', { name: 'Message' })
  await button(name).click()
  await input.fill('Restart Graphit and continue.')
  await noDesktopControls(chat)
  await button('Minimize chat').click()
  await button(name).click()
  assert.equal(await input.inputValue(), 'Restart Graphit and continue.')
  await input.press('Enter')
  await chat.getByRole('status', { name: 'Waiting for reply' }).waitFor()
  await noDesktopControls(chat)
  await page.evaluate(() => window.reply('Reviewed.'))
  await chat.getByText('Reviewed.', { exact: true }).waitFor()
  await noDesktopControls(chat)
  assert.equal(await button('Close chat').getAttribute('aria-description'), null)
  await button('Close chat').click()
  await chat.waitFor({ state: 'hidden' })
})
