// After building, run node tests/live-node-logs.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'

async function openLiveGraph(t, options, initial = {}) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage(options)
  await page.addInitScript(({ review, check, entries }) => {
    const project = { id: 'project', folder: 'C:\\Projects\\Example' }
    const graph = {
      title: 'Release',
      nodes: [
        { id: 'draft', title: 'Draft', instruction: 'Draft notes.', x: 0, y: 128 },
        { id: 'review', title: 'Review', instruction: 'Review notes.', x: 414, y: 0, ...review },
        { id: 'check', title: 'Check', instruction: 'Check links.', x: 414, y: 256, ...check },
      ],
      edges: [{ source: 'draft', target: 'review' }, { source: 'draft', target: 'check' }],
    }
    const run = { canvasId: 'canvas', graph, dispatchId: 'live', status: 'running' }
    const message = { nodeId: 'review', id: 'live:review:message', kind: 'commentary', text: 'Reading' }
    const tool = { nodeId: 'check', id: 'live:check:command', kind: 'tool', text: 'npm test', status: 'running' }
    const canvas = {
      id: run.canvasId, projectId: project.id, graph, run,
      progress: [
        { nodeId: 'draft', status: 'completed', output: 'Release notes drafted.' },
        { nodeId: 'review', status: 'running' }, { nodeId: 'check', status: 'running' },
      ],
      activity: entries ?? [{ ...message, id: 'old:review:message', text: 'Earlier draft' }, message, tool],
    }
    let activity, progress, ended
    window.graphit = {
      connect: async () => ({
        projects: [project], canvases: [canvas], tabs: [canvas.id], activeId: canvas.id,
        live: { runs: [{ canvasId: canvas.id, dispatchId: run.dispatchId, stopping: false }], prompts: [], steers: [], chats: [] },
      }),
      setCanvasGroups: async (id, groups) => { canvas.groups = structuredClone(groups) },
      onActivity: callback => { activity = callback; return () => {} },
      onPrompt: callback => { window.showPrompts = callback; return () => {} },
      onSteerReady: callback => { window.steerReady = callback; return () => {} },
      onProgress: callback => { progress = callback; return () => {} },
      onRunEnded: callback => { ended = callback; return () => {} },
      run: (_graph, canvasId, mode) => {
        progress({ nodeId: mode.retry, status: 'running' }, canvasId)
        return new Promise(resolve => { window.finishRun = resolve })
      },
    }
    window.updateEntries = () => {
      activity({ ...message, text: 'Reading revisions\n\n- Introduction\n- Release notes\n- Migration guide\n- Appendix' }, canvas.id)
      activity({ ...tool, status: 'completed' }, canvas.id)
      activity({ nodeId: 'review', id: 'live:steer', kind: 'steer', text: 'Check the examples too.' }, canvas.id)
    }
    window.commentary = entry => activity({ kind: 'commentary', ...entry }, canvas.id)
    window.finishCheck = status => progress({ nodeId: 'check', status }, canvas.id)
    window.failReview = () => {
      progress({ nodeId: 'review', status: 'failed' }, canvas.id)
      ended(canvas.id, run.dispatchId)
    }
    window.retryEntry = () => activity({ ...message, id: 'retry:review:message', text: 'Rechecking' }, canvas.id)
  }, initial)
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  const button = name => page.getByRole('button', { name, exact: true })
  return { page, button }
}

const layout = {
  id: 'layout', type: 'select', label: 'Where should the artwork appear?', required: true,
  options: [{ label: 'Beside', value: 'side', description: 'Next to the headline' }, { label: 'Below', value: 'bottom' }],
}

async function openComposer(t) {
  const { page, button } = await openLiveGraph(t)
  const select = name => button(name).getByRole('heading', { name, exact: true }).click()
  await select('Review')
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const action = name => inspector.getByRole('button', { name, exact: true })
  await page.evaluate(() => {
    window.replies = []
    window.guidance = []
    window.graphit.answerPrompt = async (...reply) => {
      window.replies.push(reply)
      if (window.answerError) throw new Error(window.answerError)
    }
    window.graphit.steer = async (...args) => { window.guidance.push(args) }
    window.steerReady({ canvasId: 'canvas', nodeId: 'review' }, 'running-review')
  })
  async function ask(field, ...others) {
    const requests = [field, ...others].map((field, index) => ({
      id: index + 1, canvasId: 'canvas', nodeId: 'review', attemptId: 'reviewing',
      prompt: {
        title: 'Codex needs your input', fields: [field],
        actions: [{ id: 'send', label: 'Send', primary: true }, { id: 'cancel', label: 'Cancel' }],
      },
    }))
    await page.evaluate(requests => window.showPrompts(requests), requests)
    await inspector.getByRole('heading', { name: field.label }).waitFor()
    return requests
  }
  const custom = inspector.getByRole('textbox', { name: 'Custom answer' })
  return { page, inspector, select, ask, action, custom, send: action('Send answer') }
}

test('a select-only question requires an explicit suggestion and sends its provider value', async t => {
  const { page, inspector, ask, action, custom, send } = await openComposer(t)
  await ask(layout)
  const choices = inspector.getByRole('group', { name: layout.label })
  assert.equal(await choices.getByRole('button', { pressed: false }).count(), layout.options.length)
  assert.equal(await custom.count(), 0)
  assert.ok(await send.isDisabled())
  await action('Beside').click()
  assert.ok(await send.isEnabled())
  assert.ok(await action('Pin question and answer').isDisabled(), 'The provider value differs from the visible label')
  await action('Beside').click()
  assert.ok(await send.isDisabled())
  await action('Beside').click()
  await action('Below').click()
  assert.equal(await action('Beside').getAttribute('aria-pressed'), 'false')
  assert.equal(await action('Below').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(await page.evaluate(() => window.replies), [])
  await send.click()
  assert.deepEqual(await page.evaluate(() => window.replies), [
    [1, 'reviewing', { action: 'send', values: { layout: 'bottom' } }],
  ])
})

test('a custom answer replaces the suggestion, keeps literal multiline text and survives a rejected send', async t => {
  const { page, inspector, ask, action, custom, send } = await openComposer(t)
  await ask({ ...layout, allowOther: true })
  await custom.fill('   ')
  await custom.press('Enter')
  assert.ok(await send.isDisabled())
  await custom.fill('Under the logo')
  await action('Beside').click()
  assert.equal(await custom.inputValue(), '')
  const pin = action('Pin question and answer')
  await pin.click()
  await custom.fill('  Above')
  assert.equal(await action('Beside').getAttribute('aria-pressed'), 'false')
  assert.equal(await pin.getAttribute('aria-pressed'), 'false')
  await pin.click()
  assert.equal(await pin.getAttribute('aria-pressed'), 'true')
  await custom.press('Shift+Enter')
  await custom.pressSequentially('@Draft')
  assert.equal(await pin.getAttribute('aria-pressed'), 'false')
  assert.equal(await inspector.getByRole('listbox', { name: 'Canvases and nodes' }).count(), 0)
  await custom.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  await custom.dispatchEvent('keydown', { key: 'Enter', repeat: true })
  assert.deepEqual(await page.evaluate(() => window.replies), [])
  await page.evaluate(() => { window.answerError = 'Reply rejected' })
  await custom.press('Enter')
  await inspector.getByRole('alert').filter({ hasText: 'Reply rejected' }).waitFor()
  assert.equal(await custom.inputValue(), '  Above\n@Draft')
  assert.ok(await send.isEnabled())
  await page.evaluate(() => { window.answerError = undefined })
  await send.click()
  const reply = [1, 'reviewing', { action: 'send', values: { layout: 'Above\n@Draft' } }]
  assert.deepEqual(await page.evaluate(() => window.replies), [reply, reply])
  assert.deepEqual(await page.evaluate(() => window.guidance), [])
})

test('answering a live question restores the separate steering draft for that turn', async t => {
  const { page, inspector, ask, action, custom } = await openComposer(t)
  const message = inspector.getByRole('textbox', { name: 'Message' })
  const steer = action('Steer agent')
  await message.fill('Keep the introduction short')
  await ask({ id: 'page', label: 'Which page?', type: 'text', required: true })
  assert.equal(await steer.count(), 0)
  assert.equal(await custom.inputValue(), '')
  await custom.fill('Contact')
  await custom.press('Enter')
  assert.deepEqual(await page.evaluate(() => window.guidance), [])
  assert.equal(await steer.count(), 0)
  await page.evaluate(() => window.showPrompts([]))
  assert.equal(await message.inputValue(), 'Keep the introduction short')
  await steer.click()
  assert.deepEqual(await page.evaluate(() => window.guidance), [['running-review', 'Keep the introduction short', []]])
  assert.deepEqual(await page.evaluate(() => window.replies), [
    [1, 'reviewing', { action: 'send', values: { page: 'Contact' } }],
  ])
})

test('the inspector offers one ordinary question at a time alongside private fields', async t => {
  const { page, inspector, ask, action, custom, send } = await openComposer(t)
  const [, next, secret] = await ask(
    { id: 'page', label: 'Which page?', type: 'text', required: true },
    { ...layout, allowOther: true },
    { id: 'code', label: 'Private code', type: 'password', required: true },
  )
  const code = inspector.getByLabel('Private code')
  assert.equal(await code.getAttribute('type'), 'password')
  assert.equal(await action('Beside').count(), 0)
  await custom.fill('Contact')
  await send.click()
  await page.evaluate(requests => window.showPrompts(requests), [next, secret])
  await action('Beside').waitFor()
  assert.equal(await custom.inputValue(), '')
  assert.equal(await code.inputValue(), '')
  await action('Below').click()
  await send.click()
  assert.deepEqual(await page.evaluate(() => window.replies), [
    [1, 'reviewing', { action: 'send', values: { page: 'Contact' } }],
    [2, 'reviewing', { action: 'send', values: { layout: 'bottom' } }],
  ])
})

test('switching running siblings keeps a suggested answer and subsequent guidance on their own turns', async t => {
  const { page, inspector, select, ask, action, custom, send } = await openComposer(t)
  const message = inspector.getByRole('textbox', { name: 'Message' })
  const steer = action('Steer agent')
  await page.evaluate(() => window.steerReady({ canvasId: 'canvas', nodeId: 'check' }, 'running-check'))
  await ask({ ...layout, allowOther: true })
  assert.equal(await message.count(), 0)
  await custom.fill('Below the logo')

  await select('Check')
  assert.equal(await message.inputValue(), '')
  assert.equal(await custom.count(), 0)
  assert.equal(await send.count(), 0)
  await message.fill('Check redirects')
  await select('Review')
  assert.equal(await steer.count(), 0)
  await action('Beside').click()
  await send.click()
  assert.deepEqual(await page.evaluate(() => window.replies), [
    [1, 'reviewing', { action: 'send', values: { layout: 'side' } }],
  ])
  assert.deepEqual(await page.evaluate(() => window.guidance), [])

  await page.evaluate(() => window.showPrompts([]))
  assert.equal(await message.inputValue(), '')
  await message.fill('Review the headline')
  await steer.click()
  await select('Check')
  assert.equal(await message.inputValue(), 'Check redirects')
  await steer.click()
  assert.deepEqual(await page.evaluate(() => window.guidance), [
    ['running-review', 'Review the headline', []], ['running-check', 'Check redirects', []],
  ])
})

test('collapsing node activity keeps a pending answer available while its log updates', async t => {
  const { page, inspector, ask, action, custom } = await openComposer(t)
  await ask({ ...layout, allowOther: true })
  const toggle = action('Toggle activity')
  const log = inspector.getByRole('log')
  await custom.fill('Below the logo')
  await log.getByText('Reading', { exact: true }).waitFor()
  await toggle.click()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  assert.ok(await log.isHidden())
  await page.evaluate(() => window.updateEntries())
  assert.equal(await custom.inputValue(), 'Below the logo')
  await toggle.click()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  await log.getByText('Check the examples too.').waitFor()
  assert.doesNotMatch(await log.innerText(), /npm test|Below the logo/)
  assert.equal(await custom.inputValue(), 'Below the logo')
})

test('a secret question and a structured request keep their own fields and actions', async t => {
  const { page, inspector, custom, send } = await openComposer(t)
  await page.evaluate(layout => {
    const target = { canvasId: 'canvas', nodeId: 'review', attemptId: 'reviewing' }
    window.showPrompts([
      { ...target, id: 1, prompt: {
        title: 'Codex needs your input', fields: [{ id: 'code', type: 'password', label: 'Private code', required: true }],
        actions: [{ id: 'send', label: 'Send', primary: true }],
      } },
      { ...target, id: 2, prompt: {
        title: 'Request from layout', fields: [{ ...layout, value: 'side' }],
        actions: [{ id: 'accept', label: 'Accept', primary: true }, { id: 'decline', label: 'Decline' }],
      } },
    ])
  }, layout)
  const code = inspector.getByLabel('Private code')
  assert.equal(await code.getAttribute('type'), 'password')
  const choice = inspector.getByRole('combobox', { name: layout.label })
  assert.equal(await choice.inputValue(), 'side')
  assert.equal(await custom.count(), 0)
  assert.equal(await send.count(), 0)
  await choice.selectOption('bottom')
  await inspector.getByRole('button', { name: 'Accept', exact: true }).click()
  await code.press('Escape')
  assert.deepEqual(await page.evaluate(() => window.replies), [
    [2, 'reviewing', { action: 'accept', values: { layout: 'bottom' } }],
    [1, 'reviewing', null],
  ])
})

// Fit the graph at full detail with both the sidebar and Activity open.
const openCardGraph = t => openLiveGraph(t, { viewport: { width: 1920, height: 1080 } })

test('Fit and minimum zoom show each first live entry and keep activity clear of questions and restart badges', async t => {
  const { page, button } = await openLiveGraph(t, { viewport: { width: 1024, height: 768 }, colorScheme: 'dark' }, {
    review: { restartApp: true }, check: { y: 156 }, entries: [],
  })
  const review = button('Review')
  const check = button('Check')
  const log = review.getByRole('region', { name: 'Review activity' })
  const other = check.getByRole('region', { name: 'Check activity' })
  const scale = page.getByTitle('Actual size')
  await review.getByLabel('In progress').waitFor()
  await button('Fit graph').click()
  await t.waitFor(async () => assert.ok(parseInt(await scale.innerText(), 10) < 100))
  const fitted = await scale.innerText()
  assert.equal(await log.count(), 0)
  assert.equal(await other.count(), 0)

  async function visibleEntry(feed, text) {
    const entry = feed.getByText(text, { exact: true })
    await entry.waitFor()
    const box = await feed.boundingBox()
    const line = await entry.boundingBox()
    assert.ok(line.y >= box.y && line.y + line.height <= box.y + box.height, text + ' fits inside the log')
  }
  await page.evaluate(() => {
    window.commentary({ nodeId: 'review', id: 'live:review:message', text: 'Reading references.' })
    window.commentary({ nodeId: 'check', id: 'live:check:command', kind: 'tool', status: 'running', text: 'npm test' })
  })
  await visibleEntry(log, 'Reading references.')
  await visibleEntry(other, 'npm test')
  assert.equal(await scale.innerText(), fitted)
  assert.equal(await page.getByRole('complementary', { name: 'Node' }).count(), 0)
  assert.doesNotMatch(await log.innerText(), /npm test/)
  assert.doesNotMatch(await other.innerText(), /Reading references/)
  const badge = await review.getByRole('img', { name: 'Graphit restart requested' }).boundingBox()
  const feed = await log.boundingBox()
  assert.ok(badge.y + badge.height < feed.y)
  await page.mouse.click(badge.x + badge.width / 2, feed.y + feed.height / 2)
  assert.ok(await log.evaluate(element => element === document.activeElement), 'The log receives clicks below the badge')

  while (await scale.innerText() !== '10%') {
    const before = await scale.innerText()
    await button('Zoom out').click()
    await t.waitFor(async () => assert.notEqual(await scale.innerText(), before))
  }
  await visibleEntry(log, 'Reading references.')
  await visibleEntry(other, 'npm test')
  await page.evaluate(() => window.showPrompts(['Page?', 'Title?', 'Link?', 'Owner?'].map((label, id) => ({
    id, canvasId: 'canvas', nodeId: 'review', attemptId: 'reading',
    prompt: {
      title: 'Codex needs your input', fields: [{ id: 'field', label, type: 'text', required: true }],
      actions: [{ id: 'send', label: 'Send', primary: true }],
    },
  }))))
  const question = review.getByRole('button', { name: 'Zoom to answer Page?' })
  await question.waitFor()
  await visibleEntry(log, 'Reading references.')
  await page.evaluate(() => window.updateEntries())
  await visibleEntry(log, 'Check the examples too.')
  await visibleEntry(other, 'npm test')
  const [notes, viewport, prompt, upper, lower] = await Promise.all([
    review.getByText('Review notes.').boundingBox(), log.boundingBox(), question.boundingBox(), review.boundingBox(), check.boundingBox(),
  ])
  assert.ok(viewport.y >= notes.y + notes.height && viewport.y + viewport.height <= prompt.y)
  assert.ok(prompt.y < upper.y + upper.height && upper.y + upper.height < lower.y)
})

test('a live card keeps its log usable and shares one pending reply with the inspector across retries', async t => {
  const { page, button } = await openCardGraph(t)
  const review = button('Review')
  const title = review.getByRole('heading', { name: 'Review' })
  const log = review.getByRole('region', { name: 'Review activity' })
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const field = review.getByRole('textbox', { name: 'Custom answer' })
  const send = scope => scope.getByRole('button', { name: 'Send answer', exact: true })
  await log.getByText('Reading').waitFor()
  await page.evaluate(() => {
    window.replies = []
    window.graphit.answerPrompt = (id, attemptId, answer) => {
      window.replies.push({ id, attemptId, answer })
      return new Promise(resolve => { window.finishReply = resolve })
    }
    window.ask = attemptId => window.showPrompts([{
      id: 1, canvasId: 'canvas', nodeId: 'review', attemptId,
      prompt: {
        title: 'Codex needs your input', fields: [{ id: 'page', label: 'Which page?', type: 'text', required: true }],
        actions: [{ id: 'send', label: 'Send', primary: true }],
      },
    }])
    window.ask('first')
  })

  await review.getByRole('heading', { name: 'Which page?' }).waitFor()
  await field.click()
  await field.pressSequentially('About us')
  assert.equal(await inspector.count(), 0)
  await page.evaluate(() => window.updateEntries())
  await log.getByText('Check the examples too.').waitFor()
  assert.ok(await log.evaluate(element => element.scrollTop > 0))
  await log.press('Home')
  await t.waitFor(async () => assert.equal(await log.evaluate(element => element.scrollTop), 0))
  assert.equal(await field.inputValue(), 'About us')
  const notes = await review.getByText('Review notes.').boundingBox()
  assert.ok((await log.boundingBox()).y >= notes.y + notes.height)
  const card = await review.boundingBox()
  assert.ok(card.y + card.height < (await button('Check').boundingBox()).y)

  await title.click()
  const inspectorField = inspector.getByRole('textbox', { name: 'Custom answer' })
  await inspectorField.fill('Different draft')
  assert.ok(await send(review).isEnabled())
  assert.ok(await send(inspector).isEnabled())
  await send(review).click()
  assert.ok(await send(review).isDisabled())
  assert.ok(await send(inspector).isDisabled())
  await inspectorField.press('Escape')
  assert.deepEqual(await page.evaluate(() => window.replies), [
    { id: 1, attemptId: 'first', answer: { action: 'send', values: { page: 'About us' } } },
  ])
  await page.evaluate(() => {
    window.showPrompts([])
    window.failReview()
  })
  await button('Retry node').click()
  await review.getByLabel('In progress').waitFor()
  await page.evaluate(() => {
    window.ask('retry')
    window.finishReply()
  })
  assert.equal(await field.inputValue(), '')
  assert.ok(await send(review).isDisabled())
  await field.fill('Contact')
  assert.ok(await send(review).isEnabled())
  await page.evaluate(() => {
    window.showPrompts([])
    window.finishRun()
  })
})

test('collapsing a live group preserves a pending answer and a paused log as activity arrives', async t => {
  const { page, button } = await openCardGraph(t)
  const review = button('Review')
  const check = button('Check')
  const log = review.getByRole('region', { name: 'Review activity' })
  const field = check.getByRole('textbox', { name: 'Custom answer' })
  await page.getByRole('complementary', { name: 'Activity' }).waitFor()
  await log.getByText('Reading').waitFor()
  const first = await review.boundingBox()
  const second = await check.boundingBox()
  await page.mouse.move(first.x - 20, first.y - 20)
  await page.mouse.down()
  await page.mouse.move(second.x + second.width / 2, second.y + second.height / 2, { steps: 5 })
  // With Activity open, both cards should stay in place as the pointer crosses them.
  assert.deepEqual(await review.boundingBox(), first)
  assert.deepEqual(await check.boundingBox(), second)
  await page.mouse.up()
  await button('Group selected nodes').click()
  await button('Collapse group').waitFor()

  const checkLog = check.getByRole('region', { name: 'Check activity' })
  await checkLog.getByLabel('Running').waitFor()
  await page.evaluate(() => {
    window.showPrompts([{
      id: 1, canvasId: 'canvas', nodeId: 'check', attemptId: 'links',
      prompt: {
        title: 'Codex needs your input', fields: [{ id: 'link', label: 'Which link?', type: 'text', required: true }],
        actions: [{ id: 'send', label: 'Send', primary: true }],
      },
    }])
  })
  await check.getByRole('heading', { name: 'Which link?' }).waitFor()
  assert.ok(await checkLog.getByText('npm test').isVisible())
  assert.equal(await checkLog.getByLabel('Running').count(), 0)
  await page.evaluate(() => window.updateEntries())
  await field.fill('Migration guide')
  await log.getByText('Check the examples too.').waitFor()
  const paused = await log.evaluate(element => new Promise(resolve => {
    if (!element.scrollTop) return resolve(0)
    element.addEventListener('scroll', () => resolve(element.scrollTop), { once: true })
    element.scrollTop /= 2
  }))
  assert.ok(paused > 0)

  await button('Collapse group').click()
  await button('Expand group').waitFor()
  assert.equal(await log.isVisible(), false)
  assert.equal(await field.isVisible(), false)
  await page.evaluate(() => window.commentary({ nodeId: 'review', id: 'live:review:examples', text: 'Examples checked.' }))
  await button('Expand group').click()
  await log.getByText('Examples checked.').waitFor()
  assert.equal(await log.evaluate(element => element.scrollTop), paused)
  assert.equal(await field.inputValue(), 'Migration guide')

  // Fill the lower card so the expanded group has to fit its growing log.
  await page.evaluate(() => {
    window.showPrompts([])
    window.commentary({
      nodeId: 'check', id: 'live:check:links',
      text: '- Introduction\n- Release notes\n- Migration guide\n- Examples\n- Appendix\n\nLinks checked.',
    })
  })
  await check.getByText('Links checked.').waitFor()
  assert.ok((await check.boundingBox()).height > second.height)

  async function fit() {
    await button('Fit graph').click()
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const lower = await check.boundingBox()
    assert.ok(lower.y + lower.height <= (await page.locator('.toolbar').boundingBox()).y, 'Check stays above the toolbar')
    return { draft: await button('Draft').boundingBox(), review: await review.boundingBox(), check: lower }
  }
  const fitted = await fit()
  assert.deepEqual(await fit(), fitted, 'Repeated fits keep the same card bounds')
})

test('live node logs reconnect, update independently, persist on completion and start fresh on retry', async t => {
  const { page, button } = await openCardGraph(t)
  const review = button('Review')
  const check = button('Check')
  const log = name => page.getByRole('complementary', { name }).getByRole('log')
  const reading = review.getByText('Reading', { exact: true })
  await reading.waitFor()
  await check.getByLabel('Running').waitFor()
  assert.doesNotMatch(await review.innerText(), /Earlier draft|npm test/)
  assert.doesNotMatch(await check.innerText(), /Reading|Earlier draft/)
  const title = review.getByRole('heading', { name: 'Review' })
  const description = review.getByText('Review notes.')
  const activity = review.getByRole('region')
  const layout = async () => ({
    title: await title.boundingBox(), notes: await description.boundingBox(),
    input: await review.getByTitle('Input').boundingBox(), output: await review.getByTitle('Drag to connect').boundingBox(),
    check: await check.boundingBox(), draft: await button('Draft').boundingBox(),
  })
  await button('Fit graph').click()
  const initial = await layout()
  const { notes, input } = initial
  assert.ok((await reading.boundingBox()).y >= notes.y + notes.height)

  await page.evaluate(() => window.updateEntries())
  const revisions = review.getByText('Reading revisions')
  await revisions.waitFor()
  await check.getByLabel('Completed').waitFor()
  assert.equal(await reading.count(), 0)
  assert.equal(await check.getByText('npm test').count(), 1)
  assert.equal(await check.getByLabel('Running').count(), 0)
  const steering = review.getByText('Check the examples too.')
  await steering.waitFor()
  const upper = await review.boundingBox()
  const viewport = await activity.boundingBox()
  assert.ok(upper.y + upper.height < initial.check.y, 'The growing review card stays clear of the check card')
  assert.ok(viewport.y >= notes.y + notes.height && viewport.y + viewport.height <= upper.y + upper.height)
  assert.deepEqual(await layout(), initial, 'Activity leaves the header, handles and neighboring cards in place')
  await t.waitFor(async () => {
    // The wire rises from Draft to the input on Review.
    const wire = await page.getByLabel('Edge from draft to review').boundingBox()
    assert.ok(wire.y >= input.y && wire.y <= input.y + input.height)
  })

  async function inLog(entry) {
    const box = await entry.boundingBox()
    assert.ok(box.y >= viewport.y && box.y + box.height <= viewport.y + viewport.height, 'Entry is visible inside the log')
  }
  await activity.press('Home')
  await t.waitFor(() => inLog(revisions))
  await activity.hover()
  await page.mouse.wheel(0, await activity.evaluate(element => element.scrollHeight))
  await t.waitFor(() => inLog(steering))
  assert.ok((await revisions.boundingBox()).y < viewport.y)
  assert.deepEqual(await layout(), initial, 'Wheel scrolling leaves the canvas and header still')
  await activity.press('Home')
  await t.waitFor(() => inLog(revisions))
  assert.deepEqual(await layout(), initial, 'Keyboard scrolling leaves the canvas and header still')
  await button('Fit graph').click()
  assert.deepEqual(await layout(), initial, 'Fitting ignores content outside the visible log')

  await page.evaluate(() => window.finishCheck('completed'))
  await check.getByTitle('Completed').waitFor()
  const completed = check.getByRole('region', { name: 'Check activity' })
  const command = completed.getByText('npm test', { exact: true })
  assert.ok(await command.isVisible())
  assert.ok(await completed.getByLabel('Completed').isVisible())
  assert.doesNotMatch(await completed.innerText(), /Reading|Earlier draft|Check the examples too/)
  assert.ok(await revisions.isVisible())
  await page.evaluate(() => window.failReview())
  await revisions.waitFor({ state: 'hidden' })
  assert.equal(await activity.count(), 0)
  assert.equal((await review.boundingBox()).height, (await button('Draft').boundingBox()).height)
  assert.ok(await command.isVisible())

  await page.evaluate(() => { window.graphit.save = async () => {} })
  const canvasTitle = page.getByRole('textbox', { name: 'Canvas title' })
  await canvasTitle.fill('Release candidate')
  assert.ok(await button('Undo').isEnabled())
  await review.click()
  const selectedTitle = page.getByRole('complementary', { name: 'Node' }).getByRole('textbox', { name: 'Title', exact: true })
  assert.equal(await selectedTitle.inputValue(), 'Review')
  await completed.click()
  await page.keyboard.press('ControlOrMeta+z')
  assert.equal(await canvasTitle.inputValue(), 'Release candidate')
  assert.ok(await completed.evaluate(element => document.activeElement === element))
  await page.keyboard.press('Delete')
  assert.ok(await completed.evaluate(element => document.activeElement === element))
  assert.equal(await selectedTitle.inputValue(), 'Review')
  await button('Retry node').click()
  await review.getByLabel('In progress').waitFor()
  assert.doesNotMatch(await review.innerText(), /Earlier draft|Reading/)
  await page.evaluate(() => window.retryEntry())
  await review.getByText('Rechecking').waitFor()
  assert.doesNotMatch(await review.innerText(), /Earlier draft|Reading/)
  assert.match(await log('Activity').innerText(), /Earlier draft[\s\S]*Reading revisions[\s\S]*npm test[\s\S]*Rechecking/)
  assert.match(await log('Activity').innerText(), /You steered\s*Check the examples too\./)
  await review.click()
  const history = await log('Node').innerText()
  assert.match(history, /Earlier draft[\s\S]*Reading revisions[\s\S]*Rechecking/)
  assert.match(history, /You steered\s*Check the examples too\./)
  assert.doesNotMatch(history, /npm test/)
  await page.evaluate(() => window.finishRun())
})

test('live logs follow new and growing entries independently, pausing until the reader returns to the bottom', async t => {
  const { page, button } = await openCardGraph(t)
  const review = button('Review').getByRole('region')
  const check = button('Check').getByRole('region')
  await review.getByText('Reading').waitFor()
  await check.getByLabel('Running').waitFor()
  async function publish(nodeId, id, ...paragraphs) {
    await page.evaluate(entry => window.commentary(entry), {
      nodeId, id: `live:${nodeId}:${id}`, text: paragraphs.join('\n\n'),
    })
    const log = nodeId === 'review' ? review : check
    await log.getByText(paragraphs.at(-1), { exact: true }).waitFor()
  }
  const position = log => log.evaluate(element => element.scrollTop)
  async function atBottom(log) {
    const { top, bottom } = await log.evaluate(element => ({
      top: element.scrollTop, bottom: element.scrollHeight - element.clientHeight,
    }))
    assert.ok(bottom > 0, 'The log overflows its card')
    assert.equal(top, bottom)
  }

  const sections = '- Introduction\n- Release notes\n- Migration guide\n- Examples\n- Appendix'
  await publish('review', 'sections', sections, 'Reviewing sections.')
  await atBottom(review)
  await publish('review', 'sections', sections, 'Reviewing sections.', 'Checking references.')
  await atBottom(review)

  const paused = await review.evaluate(element => new Promise(resolve => {
    element.addEventListener('scroll', () => resolve(element.scrollTop), { once: true })
    element.scrollTop /= 2
  }))
  assert.ok(paused > 0)
  await publish('check', 'links', sections, 'Checking links.')
  await atBottom(check)
  assert.equal(await position(review), paused)
  await publish('check', 'links', sections, 'Checking links.', 'Links verified.')
  await atBottom(check)
  assert.equal(await position(review), paused)
  await publish('review', 'sections', sections, 'Reviewing sections.', 'Checking references.', 'References verified.')
  assert.equal(await position(review), paused)
  await publish('review', 'summary', 'Preparing summary.')
  assert.equal(await position(review), paused)

  await review.press('End')
  await t.waitFor(() => atBottom(review))
  await publish('review', 'summary', 'Preparing summary.', 'Summary ready.')
  await atBottom(review)
  await publish('review', 'result', 'Review complete.')
  await atBottom(review)

  // A shorter entry can bring the bottom into view without moving the scrollbar.
  await check.press('Home')
  await t.waitFor(async () => assert.equal(await position(check), 0))
  await publish('check', 'links', 'Updating report.')
  assert.ok(await check.evaluate(element => element.scrollHeight === element.clientHeight))
  await publish('check', 'links', sections, 'Link report ready.')
  await atBottom(check)

  await page.evaluate(() => window.finishCheck('stopped'))
  await button('Check').getByLabel('Stopped').waitFor()
  assert.equal(await check.count(), 0)
  assert.ok(await review.getByText('Review complete.').isVisible())
})
