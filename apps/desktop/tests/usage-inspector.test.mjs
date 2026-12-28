// After npm run build, run node tests/usage-inspector.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

const graph = {
  title: 'Release',
  nodes: [
    { id: 'draft', title: 'Draft', instruction: 'Draft notes.', x: 0, y: 128 },
    { id: 'review', title: 'Review', instruction: 'Review notes.', x: 414, y: 0 },
    { id: 'check', title: 'Check', instruction: 'Check links.', x: 414, y: 256 },
    { id: 'publish', title: 'Publish', instruction: 'Publish notes.', x: 828, y: 128 },
  ],
  edges: [
    { source: 'draft', target: 'review' }, { source: 'draft', target: 'check' },
    { source: 'review', target: 'publish' }, { source: 'check', target: 'publish' },
  ],
}

async function editor(t, runs) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await installCanvas(page, graph)
  if (runs) await page.addInitScript(runs => {
    let usage, progress
    window.graphit.onUsage = callback => { usage = callback; return () => {} }
    window.graphit.onProgress = callback => { progress = callback; return () => {} }
    window.graphit.run = async (graph, id, mode) => {
      for (const attempt of runs[mode.retry ?? mode]) {
        usage(attempt, id)
        const { nodeId, status } = attempt
        progress({ nodeId, status, ...(status === 'completed' && { output: 'Completed ' + nodeId }) }, id)
      }
    }
  }, runs)
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog', { name: 'Usage', exact: true })
  const group = name => dialog.getByRole('group', { name, exact: true })
  async function open(scope) {
    assert.equal(await dialog.isVisible(), false)
    assert.equal(await scope.getByText('Total tokens', { exact: true }).isVisible(), false)
    await button('Usage', scope).click()
    await dialog.waitFor()
  }
  async function close() {
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  }
  async function check(name, expected) {
    const section = group(name)
    await section.waitFor()
    const terms = await section.getByRole('term').allInnerTexts()
    const values = await section.getByRole('definition').allInnerTexts()
    for (const [label, value] of Object.entries(expected)) {
      assert.equal(values[terms.indexOf(label)], value, name + ' / ' + label)
    }
  }
  return { page, button, dialog, group, open, close, check }
}

test('Usage keeps the failed attempt after retry and counts shared work once after resume', async t => {
  const model = { provider: 'openai', model: 'gpt-5.3-codex' }
  const attempt = (nodeId, inputTokens, outputTokens) => ({
    ...model, attemptId: nodeId, nodeId, status: 'completed', inputTokens, cachedInputTokens: 0, outputTokens,
  })
  const failed = { ...attempt('review', 88_000, 3_000), cachedInputTokens: 80_000, status: 'failed' }
  const { page, button, group, open, close, check } = await editor(t, {
    run: [
      attempt('draft', 40_000, 0), attempt('check', 40_000, 5_000),
      { ...failed, outputTokens: 1_000, status: 'running' }, failed,
    ],
    review: [{ ...attempt('review', 40_000, 5_000), attemptId: 'retry' }],
    resume: [attempt('publish', 80_000, 5_000)],
  })
  const node = page.getByRole('complementary', { name: 'Node' })
  await button('Run').click()
  await button('Review').click()
  await button('Retry node', node).click()
  await button('Resume').click()
  await button('Review').click()
  await open(node)
  assert.match(await group('Attempt 1').innerText(), /failed/i)
  assert.match(await group('Attempt 2').innerText(), /completed/i)
  await check('Attempt 1', {
    Provider: 'openai', Model: 'gpt-5.3-codex',
    'Input tokens': '88,000', 'Of which cached': '80,000', 'Output tokens': '3,000',
    'Total tokens': '91,000', 'Standard API estimate': '$0.07',
  })
  await check('Attempt 2', { 'Total tokens': '45,000', 'Standard API estimate': '$0.14' })
  await check('Node total', { 'Total tokens': '136,000', 'Standard API estimate': '$0.21' })
  await check('Node + ancestors', { 'Total tokens': '176,000', 'Standard API estimate': '$0.28' })
  await check('Node + descendants', { 'Total tokens': '221,000', 'Standard API estimate': '$0.42' })
  await close()
  await button('Close', node).click()

  for (const [title, branch] of [['Draft', 'Node + descendants'], ['Publish', 'Node + ancestors']]) {
    await button(title).click()
    await open(node)
    await check(branch, { 'Total tokens': '306,000', 'Standard API estimate': '$0.63' })
    await close()
    await button('Close', node).click()
  }
})

test('Usage shows the rerouted models and one combined estimate on nodes and Quick Chat', async t => {
  const attempt = {
    provider: 'openai', model: 'gpt-5.4-mini', attemptId: 'first', nodeId: 'draft', status: 'completed',
    inputTokens: 140, cachedInputTokens: 35, outputTokens: 9,
    modelUsage: [
      { model: 'gpt-5.3-codex', inputTokens: 100, cachedInputTokens: 25, outputTokens: 5 },
      { model: 'gpt-5.4-mini', inputTokens: 40, cachedInputTokens: 10, outputTokens: 4 },
    ],
  }
  const { page, button, dialog, open, close, check } = await editor(t, { run: [attempt] })
  const totals = { 'Total tokens': '149', 'Standard API estimate': '$0.000246875' }
  const details = { ...totals, Model: 'gpt-5.3-codex → gpt-5.4-mini', 'Input tokens': '140',
    'Of which cached': '35', 'Output tokens': '9' }
  await button('Run').click()
  await button('Draft').click()
  const node = page.getByRole('complementary', { name: 'Node' })
  await open(node)
  await check('Node total', totals)
  await check('Attempt 1', details)
  assert.equal(await dialog.getByRole('group', { name: /Attempt/ }).count(), 1)
  await close()
  await button('Close', node).click()

  await page.evaluate(attempt => {
    let progress
    window.graphit.onChatProgress = callback => { progress = callback; return () => {} }
    window.graphit.sendChat = async chatId => {
      progress({ kind: 'usage', attempt: { ...attempt, nodeId: chatId } }, chatId)
      return 'Received'
    }
  }, attempt)
  await button('Quick Chat for Example').click()
  const chat = page.getByRole('region', { name: 'Quick Chat for Example' })
  const input = chat.getByRole('textbox', { name: 'Message' })
  await input.fill('Review')
  await input.press('Enter')
  await chat.getByRole('log').getByText('Received', { exact: true }).waitFor()
  await open(chat)
  await check('Chat total', totals)
  await check('Turn 1 · Attempt 1', details)
  assert.equal(await dialog.getByRole('group', { name: /Attempt/ }).count(), 1)
})

test('Quick Chat distinguishes missing usage from zero and forgets usage when closed', async t => {
  const { page, button, dialog, open, close, check } = await editor(t)
  await page.evaluate(() => {
    let progress
    window.graphit.closeChat = async () => {}
    window.graphit.onChatProgress = callback => { progress = callback; return () => {} }
    window.graphit.sendChat = async (chatId, projectId, text) => {
      const attempt = { nodeId: chatId, attemptId: text, status: 'completed', model: 'gpt-5.3-codex' }
      const counts = {
        Review: { provider: 'local', inputTokens: 40_000, cachedInputTokens: 0, outputTokens: 0 },
        Continue: { provider: 'local', inputTokens: 20 },
        Fresh: { provider: 'openai', inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      }
      progress({ kind: 'usage', attempt: { ...attempt, ...counts[text] } }, chatId)
      return 'Received ' + text
    }
  })
  const launch = button('Quick Chat for Example')
  const chat = page.getByRole('region', { name: 'Quick Chat for Example' })
  async function send(text) {
    const input = chat.getByRole('textbox', { name: 'Message' })
    await input.fill(text)
    await input.press('Enter')
    await chat.getByRole('log').getByText('Received ' + text, { exact: true }).waitFor()
  }
  await launch.click()
  await send('Review')
  await send('Continue')
  await open(chat)
  await check('Turn 1 · Attempt 1', {
    Provider: 'local', Model: 'gpt-5.3-codex', 'Total tokens': '40,000', 'Output tokens': '0',
    'Standard API estimate': 'Unknown',
  })
  await check('Turn 2 · Attempt 1', { 'Output tokens': 'Unknown', 'Of which cached': 'Unknown' })
  await check('Chat total', { 'Input tokens': '40,020', 'Total tokens': 'Unknown', 'Standard API estimate': 'Unknown' })
  assert.doesNotMatch(await dialog.innerText(), /\$/)
  await close()
  await button('Close chat').click()
  await chat.waitFor({ state: 'hidden' })
  await launch.click()
  await send('Fresh')
  await open(chat)
  await check('Chat total', { 'Total tokens': '0', 'Standard API estimate': '$0.00' })
  assert.equal(await dialog.getByRole('group', { name: /Attempt/ }).count(), 1)
})
