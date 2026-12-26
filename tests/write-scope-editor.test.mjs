import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

test('nodes dispatch their saved write scopes and Quick Chat owns a temporary scope', async t => {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await installCanvas(page, {
    title: 'Release',
    nodes: [
      { id: 'draft', title: 'Draft', instruction: 'Write notes', x: 0, y: 0 },
      { id: 'review', title: 'Review', instruction: 'Check notes', x: 414, y: 0 },
    ],
    edges: [{ source: 'draft', target: 'review' }],
  })
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  await page.evaluate(() => {
    window.graphit.run = async graph => { window.dispatched = graph.nodes.map(node => node.writeScope) }
    window.graphit.onChatProgress = () => () => {}
    window.graphit.closeChat = async () => {}
    window.graphit.sendChat = async (id, project, text, settings, mentions, preferences, defaults, scope) => {
      window.sent = scope
      return 'Received ' + text
    }
  })
  const button = (name, panel = page) => panel.getByRole('button', { name, exact: true })
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const chat = page.getByRole('region', { name: 'Quick Chat for Example' })
  const saved = () => page.evaluate(() => window.saved.nodes.map(node => node.writeScope))
  async function edit(panel, action, paths) {
    await button('Write scope', panel).click()
    const dialog = page.getByRole('dialog', { name: 'Write scope' })
    if (paths) await dialog.getByRole('textbox', { name: 'Files and folders' }).fill(paths.join('\n'))
    await button(action, dialog).click()
    await dialog.waitFor({ state: 'hidden' })
  }
  async function send(text) {
    const input = chat.getByRole('textbox', { name: 'Message' })
    await input.fill(text)
    await input.press('Enter')
    await chat.getByRole('log').getByText('Received ' + text, { exact: true }).waitFor()
    return page.evaluate(() => window.sent)
  }

  const paths = ['docs/release notes.md', 'assets']
  await button('Draft').click()
  await edit(inspector, 'Apply', paths)
  await button('Close', inspector).click()
  await button('Review').click()
  await edit(inspector, 'No writes')
  await button('Close', inspector).click()
  assert.deepEqual(await saved(), [paths, []])
  await button('Run').click()
  await page.waitForFunction(() => window.dispatched)
  assert.deepEqual(await page.evaluate(() => window.dispatched), [paths, []])
  await button('Review').click()
  await edit(inspector, 'Reset')
  await button('Close', inspector).click()
  assert.deepEqual(await saved(), [paths, undefined])

  const openChat = button('Quick Chat for Example')
  await openChat.click()
  await edit(chat, 'No writes')
  assert.deepEqual(await send('Review'), [])
  await edit(chat, 'Reset')
  assert.equal(await send('Continue'), undefined)
  await edit(chat, 'Apply', ['summary.md'])
  assert.deepEqual(await send('Summarize'), ['summary.md'])
  await button('Close chat').click()
  await openChat.click()
  assert.equal(await send('New task'), undefined)
  assert.deepEqual(await saved(), [paths, undefined])
})
