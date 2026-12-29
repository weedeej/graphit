// Run node tests/card-questions.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/renderer.tsx', import.meta.url))],
  bundle: true, write: false, outdir: '.', loader: { '.woff2': 'dataurl' },
})

async function openQuestions(t, { compact, narrow = compact }) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage(narrow
    ? { viewport: { width: 1024, height: 600 }, colorScheme: 'dark' }
    : { viewport: { width: 1680, height: 960 }, colorScheme: 'light' })
  await installCanvas(page, {
    title: 'Release',
    nodes: [
      { id: 'draft', title: 'Draft', instruction: 'Write notes.', x: 0, y: 0 },
      { id: 'review', title: 'Review', instruction: 'Review notes. Verify links and publication dates.', x: 2400, y: 0 },
      { id: 'check', title: 'Check', instruction: 'Check links.', x: 2400, y: compact ? 156 : 256 },
    ],
    edges: [{ source: 'draft', target: 'review' }, { source: 'draft', target: 'check' }],
  })
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.evaluate(async () => {
    const session = await window.graphit.load()
    const canvas = session.canvases[0]
    const canvasId = canvas.id
    const dispatchId = 'live'
    canvas.run = { canvasId, graph: canvas.graph, dispatchId, status: 'running' }
    canvas.progress = ['review', 'check'].map(nodeId => ({ nodeId, status: 'running' }))
    canvas.activity = [{ nodeId: 'review', id: 'live:review:reading', kind: 'commentary', text: 'Reading changes.' }]
    const text = (id, label) => ({ id, label, type: 'text', required: true })
    const ask = (nodeId, id, fields) => ({
      canvasId, nodeId, attemptId: nodeId + '-turn', id,
      prompt: { title: 'Codex needs input', fields, actions: [{ id: 'send', label: 'Send', primary: true }] },
    })
    let prompts = [
      ask('review', 2, [text('owner', 'Owner?'), text('link', 'Page link?')]),
      ask('review', 1, [text('title', 'Title?')]),
      ask('review', 3, [{ id: 'format', type: 'select', label: 'Format?', options: [{ label: 'Short', value: 'brief' }] }]),
      ask('check', 4, [text('title', 'Title?')]),
    ]
    session.live = { runs: [{ canvasId, dispatchId, stopping: false }], prompts, steers: [], chats: [] }
    window.graphit.connect = async () => session
    window.graphit.onActivity = send => { window.activity = entry => send(entry, canvasId); return () => {} }
    let update
    window.graphit.onPrompt = callback => { update = callback; return () => {} }
    window.replies = []
    window.graphit.answerPrompt = async (id, attempt, answer) => {
      window.replies.push([id, attempt, answer])
      prompts = prompts.filter(prompt => prompt.id !== id)
      update(prompts)
    }
  })
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const review = button('Review')
  const check = button('Check')
  const log = review.getByRole('region', { name: 'Review activity' })
  const zoom = (label, scope = review) => button('Zoom to answer ' + label, scope)
  const fit = async () => {
    await button('Fit graph').click()
    await zoom('Title?', check).waitFor()
  }
  async function focused(control, ...related) {
    await t.waitFor(async () => {
      assert.ok(await control.evaluate(element => document.activeElement === element), 'Expected focus on ' + control)
      const card = await review.boundingBox()
      const title = await review.getByRole('heading', { name: 'Review', exact: true }).boundingBox()
      const instruction = await review.getByText('Review notes.').boundingBox()
      const activity = await log.boundingBox()
      const questions = await review.locator('.task-questions').boundingBox()
      assert.ok(card.y <= title.y && title.y + title.height <= instruction.y)
      assert.ok(instruction.y + instruction.height <= activity.y && activity.height > 0)
      assert.ok(activity.y + activity.height <= questions.y && questions.y + questions.height <= card.y + card.height)
      for (const item of [control, ...related]) {
        const target = await item.boundingBox()
        assert.ok(target.x >= questions.x && target.x + target.width <= questions.x + questions.width)
        assert.ok(Math.round(target.y) >= Math.round(questions.y) &&
          Math.round(target.y + target.height) <= Math.round(questions.y + questions.height),
          item + ' fits inside the scrolling questions')
      }
    })
  }
  await fit()
  return { page, button, review, check, log, zoom, fit, focused }
}

test('zooming to a full-height answer from Fit keeps the card clear of the minimap', async t => {
  const { page, review, zoom, focused } = await openQuestions(t, { compact: false, narrow: true })
  await zoom('Title?').press('Enter')
  await focused(review.getByRole('textbox', { name: 'Custom answer' }))
  const card = await review.boundingBox()
  const map = await page.getByTestId('rf__minimap').boundingBox()
  assert.ok(card.x + card.width <= map.x || map.x + map.width <= card.x ||
    card.y + card.height <= map.y || map.y + map.height <= card.y, 'The minimap obscures the card')
})

test('a compact card shows the later field, its label and focus ring together', async t => {
  const { page, review, zoom, focused } = await openQuestions(t, { compact: true })
  await zoom('Page link?').press('Enter')
  const field = review.getByRole('textbox', { name: 'Page link?' })
  await focused(field, review.getByText('Page link?', { exact: true }))
  assert.equal(await page.getByTitle('Actual size').innerText(), '100%')
  const ring = await field.evaluate(element => {
    const style = getComputedStyle(element)
    return parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset)
  })
  const box = await field.boundingBox()
  const viewport = await review.locator('.task-questions').boundingBox()
  assert.ok(ring > 0 && box.y - ring >= viewport.y && box.y + box.height + ring <= viewport.y + viewport.height)
})

test('a compact live card keeps the single answer and its focus ring in view below the log', async t => {
  const { page, button, review, zoom, focused } = await openQuestions(t, { compact: true })
  await zoom('Title?').press('Enter')
  const answer = review.getByRole('textbox', { name: 'Custom answer' })
  const heading = review.getByRole('heading', { name: 'Title?' })
  const field = review.locator('.message-field').filter({ has: page.getByRole('textbox', { name: 'Custom answer' }) })
  const percentage = () => page.getByTitle('Actual size').innerText()
  await answer.waitFor()
  while (await answer.isVisible()) {
    await focused(answer, heading, button('Send answer', field))
    const viewport = await review.locator('.task-questions').boundingBox()
    const box = await field.boundingBox()
    const ring = await field.evaluate(element => {
      const spread = getComputedStyle(element).boxShadow.match(/[\d.]+px/g)?.at(-1)
      return parseFloat(spread) * element.getBoundingClientRect().height / element.offsetHeight
    })
    assert.ok(ring > 0 && box.y - ring >= viewport.y && box.y + box.height + ring <= viewport.y + viewport.height,
      'The entire reply border and focus ring should be visible at ' + await percentage())
    const before = await percentage()
    await button('Zoom out').click()
    await t.waitFor(async () => assert.notEqual(await percentage(), before))
    if (await answer.isVisible()) await answer.focus()
  }
})

test('a live subagent row keeps a compact answer usable through Fit and back', async t => {
  const { page, button, review, zoom, fit } = await openQuestions(t, { compact: true })
  const row = review.getByRole('group', { name: 'Review subagents' })
  const answer = review.getByRole('textbox', { name: 'Custom answer' })
  const send = button('Send answer', review).first()
  async function aboveRow(...controls) {
    const viewport = await review.locator('.task-questions').boundingBox()
    const strip = await row.boundingBox()
    assert.ok(viewport.y + viewport.height <= strip.y, 'Questions must not overlap the robots')
    for (const control of controls) {
      const box = await control.boundingBox()
      assert.ok(Math.round(box.y) >= Math.round(viewport.y) &&
        Math.round(box.y + box.height) <= Math.round(viewport.y + viewport.height),
        control + ' fits inside the scrolling questions')
    }
  }

  await zoom('Title?').press('Enter')
  await answer.fill('Release')
  await page.evaluate(() => window.activity({
    nodeId: 'review', attemptId: 'review-turn', id: 'live:review-turn:links',
    kind: 'tool', status: 'running', text: 'Subagent Links · running',
    subagent: { id: 'links', name: 'Links', state: 'running', lifecycle: true },
  }))
  await button('Links, In progress', row).waitFor()
  await aboveRow(answer, send)
  assert.ok(await answer.evaluate(element => document.activeElement === element))
  await fit()
  await zoom('Title?').focus()
  await aboveRow(zoom('Title?'))
  await zoom('Title?').click()
  await answer.waitFor()
  await aboveRow(answer, send)
  assert.equal(await answer.inputValue(), 'Release')
  await send.click()
  assert.deepEqual(await page.evaluate(() => window.replies), [
    [1, 'review-turn', { action: 'send', values: { title: 'Release' } }],
  ])
})

for (const compact of [false, true]) {
  test((compact ? 'compact' : 'regular') + ' cards reveal each pending field from Fit and send only its own answers', async t => {
    const { page, button, review, check, log, zoom, fit, focused } = await openQuestions(t, { compact })
    const tab = () => page.keyboard.press('Tab')
    const enter = () => page.keyboard.press('Enter')
    const answer = review.getByRole('textbox', { name: 'Custom answer' })
    const owner = review.getByRole('textbox', { name: 'Owner?' })
    const link = review.getByRole('textbox', { name: 'Page link?' })
    await log.focus()
    for (const label of ['Owner?', 'Page link?', 'Title?', 'Format?']) {
      await tab()
      await focused(zoom(label))
    }
    await page.keyboard.press('Shift+Tab')
    await enter()
    await focused(answer, review.getByRole('heading', { name: 'Title?' }), button('Send answer', review).first())
    await page.keyboard.type('Release')
    await fit()
    await zoom('Page link?').press('Enter')
    await focused(link, review.getByText('Page link?', { exact: true }))
    await page.keyboard.type('notes.html')
    const percentage = async () => parseInt(await page.getByTitle('Actual size').innerText(), 10)
    while (await link.isVisible()) {
      const before = await percentage()
      await button('Zoom out').click()
      await t.waitFor(async () => assert.ok(await percentage() < before))
      if (await link.isVisible()) {
        await link.focus()
        await focused(link)
      }
    }
    await fit()
    await zoom('Owner?').click()
    await focused(owner)
    assert.equal(await link.inputValue(), 'notes.html')
    await owner.fill('Sam')
    await button('Send', review).click()

    await fit()
    await zoom('Format?').press('Enter')
    await focused(button('Short', review))
    await enter()
    await tab()
    await focused(button('Send answer', review).last())
    await enter()

    await fit()
    await zoom('Title?').click()
    await focused(answer)
    assert.equal(await answer.inputValue(), 'Release')
    await enter()
    await fit()
    await zoom('Title?', check).press('Enter')
    await page.keyboard.type('References')
    await enter()
    assert.deepEqual(await page.evaluate(() => window.replies), [
      [2, 'review-turn', { action: 'send', values: { owner: 'Sam', link: 'notes.html' } }],
      [3, 'review-turn', { action: 'send', values: { format: 'brief' } }],
      [1, 'review-turn', { action: 'send', values: { title: 'Release' } }],
      [4, 'check-turn', { action: 'send', values: { title: 'References' } }],
    ])
  })
}
