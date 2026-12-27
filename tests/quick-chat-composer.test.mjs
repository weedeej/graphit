// Run node tests/quick-chat-composer.test.mjs against dist or GRAPHIT_TEST_DIST.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const answer = scope => scope.getByRole('textbox', { name: 'Custom answer' })

async function openChat(t) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await installCanvas(page, {
    title: 'Website', edges: [],
    nodes: [{ id: 'review', title: 'Review', instruction: 'Review the website', x: 0, y: 0 }],
  })
  await page.addInitScript(() => {
    const api = window.graphit
    const prompt = field => ({
      title: 'Codex needs your input', fields: [field],
      actions: [{ id: 'send', label: 'Send', primary: true }, { id: 'cancel', label: 'Cancel' }],
    })
    const node = { canvasId: 'canvas', nodeId: 'review' }
    const pending = [{
      ...node, id: 1, attemptId: 'node-turn',
      prompt: prompt({ id: 'page', type: 'text', required: true, label: 'Which page?' }),
    }]
    api.connect = async () => {
      const library = await api.load()
      const [canvas] = library.canvases
      canvas.progress = [{ nodeId: node.nodeId, status: 'running' }]
      library.projects.push({ id: 'reports', folder: 'C:\\Projects\\Reports' })
      library.canvases.push({
        id: 'annual', projectId: 'reports', progress: [], activity: [],
        graph: { title: 'Annual', edges: [], nodes: [{ id: 'source', title: 'Forecast', instruction: 'Compare', x: 0, y: 0 }] },
      })
      return { ...library, live: {
        runs: [{ canvasId: canvas.id, dispatchId: 'run', stopping: false }],
        steers: [{ target: node, steerId: 'node-steer' }], chats: [], prompts: [...pending],
      } }
    }
    let publish, progress, chatId
    const listeners = new Set()
    api.onPrompt = callback => { publish = callback; return () => {} }
    api.onSteerReady = callback => { listeners.add(callback); return () => listeners.delete(callback) }
    api.onChatProgress = callback => { progress = callback; return () => {} }
    window.report = text => progress({ kind: 'commentary', id: text, text }, chatId)
    window.messages = []
    window.guidance = []
    window.replies = []
    window.followUps = []
    api.proposeFollowUp = async (project, text, evidence) => { window.followUps.push({ project, text, evidence }) }
    api.sendChat = (id, project, text) => {
      chatId = id
      window.messages.push({ project, text })
      for (const ready of listeners) ready({ chatId }, 'chat-steer')
      return new Promise(resolve => { window.finish = resolve })
    }
    let requestId = 1
    window.ask = field => window.request(prompt(field))
    window.request = prompt => {
      pending.push({ id: ++requestId, chatId, attemptId: 'chat-turn', prompt })
      publish([...pending])
    }
    api.answerPrompt = async (id, attemptId, response, pins) => {
      window.replies.push({ id, attemptId, response, pins })
      const index = pending.findIndex(item => item.id === id && item.attemptId === attemptId)
      if (index === -1) throw new Error('Unknown question')
      if (pending[index].chatId) window.report('Checking the report')
      pending.splice(index, 1)
      publish([...pending])
    }
    api.steer = async (id, text, mentions) => {
      window.guidance.push({ id, text, mentions })
      progress({ kind: 'steer', id: 'steer', text }, chatId)
    }
    api.closeChat = async () => {}
  })
  await page.goto(pathToFileURL(resolve(process.env.GRAPHIT_TEST_DIST || 'dist', 'index.html')).href)
  const name = 'Quick Chat for Reports'
  const chat = page.getByRole('region', { name })
  const message = chat.getByRole('textbox', { name: 'Message' })
  const inspector = page.getByRole('complementary', { name: 'Node' })
  await button(page, 'Review').getByRole('heading', { name: 'Review' }).click()
  await answer(inspector).fill('Home')
  if (!await button(page, name).isVisible()) await button(page, 'Show sidebar').click()
  await button(page, name).click()
  await message.fill('Review the report')
  await message.press('Enter')
  await button(chat, 'Steer agent').waitFor()
  const restore = button(page, 'Chat for Reports')
  return { page, chat, message, inspector, restore }
}

test('Quick Chat restores the answer and the interrupted steering draft separately from a live node', async t => {
  const { page, chat, message, inspector, restore } = await openChat(t)
  const log = chat.getByRole('log')
  const custom = answer(chat)
  await message.fill('Use @')
  await chat.getByRole('option', { name: 'Forecast' }).waitFor()
  assert.equal(await chat.getByRole('option', { name: 'Review' }).count(), 0)
  await chat.getByRole('option', { name: 'Forecast' }).click()
  const draft = await message.inputValue()
  assert.equal(draft.trim(), 'Use @Forecast')
  await page.evaluate(() => window.ask({ id: 'page', label: 'Which page?', type: 'text', required: true }))
  assert.equal(await custom.inputValue(), '')
  assert.equal(await message.count(), 0)
  await custom.fill('Summary')
  assert.equal(await button(chat, 'Pin question and answer').count(), 0)
  await button(chat, 'Minimize chat').click()
  assert.ok(await chat.isHidden())
  assert.equal(await answer(inspector).inputValue(), 'Home')
  await restore.press('Enter')
  assert.equal(await custom.inputValue(), 'Summary')
  assert.equal(await button(chat, 'Pin question and answer').count(), 0)
  assert.ok(await custom.evaluate(field => field === document.activeElement), 'Restoring the chat focuses its answer')
  await page.keyboard.press('Enter')
  await log.getByText('Checking the report', { exact: true }).waitFor()
  assert.doesNotMatch(await log.innerText(), /Home|Summary|You steered/)
  assert.deepEqual(await page.evaluate(() => window.replies), [{
    id: 2, attemptId: 'chat-turn', response: { action: 'send', values: { page: 'Summary' } },
    pins: undefined,
  }])
  assert.equal(await message.inputValue(), draft)
  await button(chat, 'Steer agent').click()
  await log.getByText('You steered', { exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.guidance), [{
    id: 'chat-steer', text: draft,
    mentions: [{ id: 'annual', nodeId: 'source', start: draft.indexOf('@'), end: draft.trimEnd().length }],
  }])
  await page.evaluate(() => window.finish('Reviewed'))
  await button(chat, 'Send message').waitFor()
  const result = chat.getByRole('group', { name: 'Result', exact: true })
  assert.equal(await button(result, 'Pin result').count(), 0)
  assert.ok(await button(result, 'Steer result').isEnabled())
  await button(result, 'Follow up').click()
  await result.getByLabel('Follow-up instructions').fill('Check the references')
  await button(result, 'Propose follow-up').click()
  assert.deepEqual(await page.evaluate(() => window.followUps), [{
    project: 'reports', text: 'Check the references', evidence: { source: 'Quick Chat · Turn 1', quote: 'Reviewed' },
  }])
  assert.equal(await message.inputValue(), '')
  await message.fill('Check the totals')
  await message.press('Enter')
  assert.deepEqual(await page.evaluate(() => window.messages), [
    { project: 'reports', text: 'Review the report' }, { project: 'reports', text: 'Check the totals' },
  ])
  await button(chat, 'Close chat').click()
  assert.ok(await restore.isHidden())
  assert.equal(await answer(inspector).inputValue(), 'Home')
  await answer(inspector).press('Enter')
  assert.deepEqual(await page.evaluate(() => window.replies.at(-1)), {
    id: 1, attemptId: 'node-turn', response: { action: 'send', values: { page: 'Home' } }, pins: undefined,
  })
})

test('Quick Chat only sends a selected provider value for a restricted question after restoring', async t => {
  const { page, chat, message, restore } = await openChat(t)
  await page.evaluate(() => window.ask({
    id: 'page', type: 'select', label: 'Which page?', required: true,
    options: [{ label: 'Overview', value: 'intro' }, { label: 'Breakdown', value: 'detail' }],
  }))
  const send = button(chat, 'Send answer')
  assert.ok(await send.isDisabled())
  assert.equal(await message.count(), 0)
  assert.equal(await answer(chat).count(), 0)
  await button(chat, 'Overview').click()
  await button(chat, 'Breakdown').click()
  await button(chat, 'Minimize chat').click()
  await restore.click()
  assert.equal(await button(chat, 'Breakdown').getAttribute('aria-pressed'), 'true')
  assert.equal(await button(chat, 'Pin question and answer').count(), 0)
  assert.deepEqual(await page.evaluate(() => window.replies), [])
  await send.click()
  assert.deepEqual(await page.evaluate(() => window.replies), [{
    id: 2, attemptId: 'chat-turn', response: { action: 'send', values: { page: 'detail' } }, pins: undefined,
  }])
  await button(chat, 'Steer agent').waitFor()
  assert.deepEqual(await page.evaluate(() => window.guidance), [])
})

test('Quick Chat sends multi-field answers without offering project pins', async t => {
  const { page, chat } = await openChat(t)
  await page.evaluate(() => window.request({
    title: 'Report details',
    fields: [
      { id: 'title', type: 'text', label: 'Report title', required: true },
      { id: 'format', type: 'select', label: 'Format', required: true, options: [{ label: 'PDF', value: 'PDF' }] },
    ],
    actions: [{ id: 'send', label: 'Send', primary: true }, { id: 'cancel', label: 'Cancel' }],
  }))
  const form = chat.getByRole('form', { name: 'Report details' })
  await form.getByLabel('Report title').fill('Forecast')
  await form.getByLabel('Format').selectOption('PDF')
  assert.equal(await button(form, 'Pin question and answer').count(), 0)
  await button(form, 'Send').click()
  await button(chat, 'Steer agent').waitFor()
  assert.deepEqual(await page.evaluate(() => window.replies), [{
    id: 2, attemptId: 'chat-turn', response: { action: 'send', values: { title: 'Forecast', format: 'PDF' } }, pins: undefined,
  }])
})

test('Quick Chat keeps a private field separate from a concurrent structured request', async t => {
  const { page, chat, message } = await openChat(t)
  await message.fill('Compare the quarters')
  await page.evaluate(() => {
    window.ask({ id: 'code', type: 'password', label: 'Private code', required: true })
    window.request({
      title: 'Report format',
      fields: [{
        id: 'format', type: 'select', label: 'Format', required: true,
        options: [{ label: 'Document', value: 'doc' }, { label: 'Plain text', value: 'txt' }],
      }],
      actions: [{ id: 'accept', label: 'Accept', primary: true }, { id: 'decline', label: 'Decline' }],
    })
  })
  const code = chat.getByLabel('Private code')
  assert.equal(await code.getAttribute('type'), 'password')
  assert.equal(await answer(chat).count(), 0)
  assert.equal(await button(chat, 'Pin question and answer').count(), 0)
  await code.fill('fixture-only')
  const accept = button(chat, 'Accept')
  await accept.click()
  assert.deepEqual(await page.evaluate(() => window.replies), [])
  await chat.getByRole('combobox', { name: 'Format' }).selectOption('txt')
  await accept.click()
  assert.equal(await code.inputValue(), 'fixture-only')
  assert.equal(await message.count(), 0)
  await button(chat, 'Cancel').click()
  assert.equal(await message.inputValue(), 'Compare the quarters')
  assert.deepEqual(await page.evaluate(() => window.replies), [
    { id: 3, attemptId: 'chat-turn', response: { action: 'accept', values: { format: 'txt' } }, pins: undefined },
    { id: 2, attemptId: 'chat-turn', response: { action: 'cancel', values: {} }, pins: undefined },
  ])
  assert.doesNotMatch(await chat.getByRole('log').innerText(), /fixture-only|You steered/)
})

test('Quick Chat preserves the reading position through hidden updates and follows again at the bottom', async t => {
  const { page, chat, restore } = await openChat(t)
  const log = chat.getByRole('log')
  const position = () => log.evaluate(async element => {
    // Wait for the visible feed to lay out and deliver its resize and scroll events.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return { top: element.scrollTop, bottom: element.scrollHeight - element.clientHeight - element.scrollTop }
  })
  await page.evaluate(async () => {
    await document.fonts.ready
    for (const month of 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')) {
      window.report('Comparing the forecast with actual spending for ' + month)
    }
  })
  await log.getByText(/spending for Dec/).waitFor()
  const latest = await position()
  assert.ok(latest.top > 0)
  assert.equal(latest.bottom, 0)
  await log.evaluate(element => element.scrollTo(0, 0))
  assert.equal((await position()).top, 0)
  await button(chat, 'Minimize chat').click()
  await page.evaluate(() => window.report('Checking the year-end totals'))
  await page.getByText('Checking the year-end totals').waitFor({ state: 'attached' })
  await restore.click()
  await log.getByText('Checking the year-end totals').waitFor()
  assert.equal((await position()).top, 0, 'Restoring the chat keeps the reader at the top')
  await page.evaluate(() => window.report('Checking the appendix'))
  await log.getByText('Checking the appendix').waitFor()
  assert.equal((await position()).top, 0)
  await log.evaluate(element => element.scrollTo(0, element.scrollHeight))
  assert.equal((await position()).bottom, 0)
  await page.evaluate(() => window.report('The totals match'))
  await log.getByText('The totals match').waitFor()
  assert.equal((await position()).bottom, 0)
})
