// Run node --test tests/activity-durations.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/renderer.tsx', import.meta.url))],
  bundle: true, write: false, outdir: '.', loader: { '.woff2': 'dataurl' },
})

const now = Date.now()
const ago = seconds => now - seconds * 1000
const graph = {
  title: 'Release',
  nodes: ['Draft', 'Review', 'Check'].map((id, i) => ({
    id, title: id, instruction: id + ' notes.', x: i ? 414 : 0, y: i === 2 ? 256 : 0,
  })),
  edges: ['Review', 'Check'].map(target => ({ source: 'Draft', target })),
}
const run = { canvasId: 'canvas', graph, dispatchId: 'run', status: 'running', startedAt: ago(237) }
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const duration = (scope, label) => scope.getByLabel('Duration, ' + label, { exact: true })
const durations = scope => scope.getByLabel(/^Duration, /).allInnerTexts()

async function open(t, saved, chats = []) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await page.clock.setFixedTime(now)
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.evaluate(({ graph, saved, chats }) => {
    const project = { id: 'project', folder: 'C:\\Projects\\Example' }
    const canvas = { id: 'canvas', projectId: project.id, graph, progress: [], activity: [], ...saved }
    const runs = canvas.run?.status === 'running'
      ? [{ canvasId: canvas.id, dispatchId: canvas.run.dispatchId, stopping: false }] : []
    window.graphit = {
      connect: async () => ({
        projects: [project], canvases: [canvas], tabs: [canvas.id], activeId: canvas.id,
        live: { runs, prompts: [], steers: [], chats },
      }),
      onProgress: send => { window.progress = event => send(event, canvas.id); return () => {} },
      onActivity: send => { window.activity = event => send(event, canvas.id); return () => {} },
      onRunEnded: send => { window.finish = run => send(canvas.id, run.dispatchId, undefined, run); return () => {} },
      onChatProgress: send => { window.chatProgress = event => send(event, 'chat'); return () => {} },
      onChatEnded: send => { window.chatEnded = () => send('chat', 'completed', 'Done.'); return () => {} },
    }
  }, { graph, saved, chats })
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  await button(page, 'Draft').waitFor()
  return { page, combined: page.getByRole('complementary', { name: 'Activity' }),
    inspector: page.getByRole('complementary', { name: 'Node' }) }
}

test('parallel nodes and their tools keep independent clocks in Activity, cards and the node log', async t => {
  const review = { nodeId: 'Review', status: 'running', startedAt: ago(103) }
  const check = { nodeId: 'Check', status: 'running', startedAt: ago(84) }
  const tool = { nodeId: 'Review', id: 'run:review', kind: 'tool', text: 'Read draft', status: 'running', startedAt: ago(12) }
  const { page, combined, inspector } = await open(t, {
    run, progress: [{ nodeId: 'Draft', status: 'completed' }, review, check],
    activity: [tool, { nodeId: 'Check', id: 'run:check', kind: 'tool', text: 'Check links',
      status: 'completed', startedAt: ago(8), endedAt: ago(3) }],
  })
  const card = page.getByRole('region', { name: 'Review activity' })
  await duration(combined, '3m 57s').waitFor()
  assert.deepEqual(await durations(button(combined, 'Show Review')), ['1m 43s'])
  assert.deepEqual(await durations(button(combined, 'Show Check')), ['1m 24s'])
  assert.deepEqual(await durations(button(combined, 'Show Draft')), [])
  assert.deepEqual(await durations(card), ['12s'])

  await page.clock.setFixedTime(now + 4000)
  await duration(combined, '4m 1s').waitFor()
  assert.deepEqual(await durations(combined.getByRole('log')), ['1m 47s', '16s', '1m 28s', '5s'])
  await button(combined, 'Show Review').click()
  await duration(inspector, '1m 47s').waitFor()
  assert.deepEqual(await durations(inspector.getByRole('log')), ['16s'])
  assert.doesNotMatch(await inspector.innerText(), /Check links/)

  await page.evaluate(({ run, review, check, tool }) => {
    window.activity({ ...tool, status: 'completed', endedAt: Date.now() - 3000 })
    window.progress({ ...review, status: 'completed', output: 'Reviewed.', endedAt: Date.now() - 2000 })
    window.progress({ ...check, status: 'completed', output: 'Checked.', endedAt: Date.now() - 1000 })
    window.finish({ ...run, status: 'completed', endedAt: Date.now() })
  }, { run, review, check, tool })
  await inspector.getByText('Reviewed.', { exact: true }).waitFor()
  await page.clock.setFixedTime(now + 60_000)
  assert.deepEqual(await durations(inspector), ['1m 45s', '13s'])
  await button(page, 'Activity').click()
  await duration(combined, '4m 1s').waitFor()
  assert.deepEqual(await durations(combined.getByRole('log')), ['1m 45s', '13s', '1m 27s', '5s'])
})

test('a finished node shows its timed activity above its result until the canvas run ends', async t => {
  const check = { nodeId: 'Check', status: 'running', startedAt: ago(103) }
  const { page, inspector } = await open(t, {
    run, progress: [{ nodeId: 'Draft', status: 'completed' }, check, {
      nodeId: 'Review', status: 'completed', output: 'Review **passed**.', startedAt: ago(237), endedAt: ago(103),
    }],
    activity: [
      { nodeId: 'Review', id: 'run:ada', kind: 'tool', text: 'Subagent Ada · completed', status: 'completed',
        subagent: { id: 'ada', name: 'Ada', state: 'completed', lifecycle: true }, startedAt: ago(200), endedAt: ago(158) },
      { nodeId: 'Review', id: 'run:notes', kind: 'commentary', text: 'Checking the draft.\n\n'.repeat(20) },
      { nodeId: 'Review', id: 'run:test', kind: 'tool', text: 'Run tests', status: 'completed',
        startedAt: ago(112), endedAt: ago(103) },
      { nodeId: 'Check', id: 'run:check', kind: 'tool', text: 'Check links', status: 'running', startedAt: ago(12) },
    ],
  })
  await button(page, 'Review').getByRole('heading').click()
  await inspector.getByRole('heading', { name: 'Review', exact: true }).waitFor()
  const status = inspector.getByRole('heading', { name: /^Completed/ })
  const log = inspector.getByRole('log')
  const result = inspector.getByRole('group', { name: 'Result' })
  const title = inspector.getByRole('textbox', { name: 'Title' })
  const instructions = inspector.getByRole('textbox', { name: 'Instructions' })
  await page.clock.setFixedTime(now + 60_000)
  assert.deepEqual(await durations(status), ['2m 14s'])
  assert.deepEqual(await durations(log), ['42s', '9s'])
  assert.doesNotMatch(await log.innerText(), /Check links/)
  const latest = await log.getByText('Run tests').boundingBox()
  const answer = await result.getByText('Review passed.').boundingBox()
  assert.ok(latest.y >= (await status.boundingBox()).y && latest.y + latest.height <= answer.y)
  assert.ok(answer.y + answer.height <= (await title.boundingBox()).y)
  assert.ok(answer.y + answer.height <= page.viewportSize().height)
  assert.equal(await title.inputValue(), 'Review')
  assert.equal(await instructions.inputValue(), 'Review notes.')
  assert.equal(await instructions.isEditable(), false)
  const worker = log.getByText('Subagent Ada · completed')
  await log.press('Home')
  await t.waitFor(async () => assert.ok((await worker.boundingBox()).y >= (await log.boundingBox()).y))
  const toggle = button(inspector, 'Toggle activity')
  await toggle.click()
  assert.ok(await log.isHidden())
  await button(result, 'Plain text').click()
  await result.getByText('Review **passed**.', { exact: true }).waitFor()
  await toggle.click()
  assert.ok(await log.isVisible())
  assert.ok((await worker.boundingBox()).y >= (await log.boundingBox()).y)
  const usage = button(inspector, 'Usage')
  const dialog = page.getByRole('dialog', { name: 'Usage' })
  // Open Usage in the same browser task as Escape, while the trigger still has focus.
  await usage.evaluate(trigger => trigger.addEventListener('keydown', () => trigger.click(), { once: true }))
  await usage.press('Escape')
  assert.ok(await dialog.isHidden())
  assert.ok(await status.isVisible())
  await usage.click()
  await dialog.getByRole('group', { name: 'Node total' }).waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  assert.ok(await status.isVisible())

  await page.evaluate(({ run, check }) => {
    window.progress({ ...check, status: 'completed', endedAt: Date.now() })
    window.finish({ ...run, status: 'completed', endedAt: Date.now() })
  }, { run, check })
  await inspector.getByRole('heading', { name: 'Output' }).waitFor()
  assert.ok(await button(result, 'Formatted text').isVisible())
  assert.ok(await title.isEditable())
  assert.ok(await instructions.isEditable())
  assert.ok((await instructions.boundingBox()).y < (await result.boundingBox()).y)
})

test('a retry keeps same-name workers and their previous attempts on separate clocks', async t => {
  const legacy = { nodeId: 'Review', attemptId: 'older', status: 'failed' }
  const previous = { nodeId: 'Review', attemptId: 'first', status: 'failed', startedAt: ago(380), endedAt: ago(300) }
  const retry = { nodeId: 'Review', attemptId: 'retry', status: 'running', startedAt: ago(98) }
  const worker = (id, attemptId, state, startedAt, endedAt) => ({
    nodeId: 'Review', id, attemptId, kind: 'tool', text: 'Subagent Ada · ' + state,
    subagent: { id, name: 'Ada', state, lifecycle: true },
    status: endedAt ? 'completed' : 'running', startedAt, endedAt,
  })
  const { page, combined, inspector } = await open(t, {
    run, progress: [{ nodeId: 'Review', status: 'running', startedAt: ago(103) }],
    usageAttempts: [legacy, previous, retry],
    activity: [
      { nodeId: 'Review', id: 'legacy:untracked', kind: 'tool', text: 'Read brief', status: 'running', startedAt: ago(490) },
      { nodeId: 'Review', id: 'archive:older:read', kind: 'tool', text: 'Read first draft', status: 'failed' },
      worker('old:first:copy', 'first', 'completed', ago(364), ago(343)),
      worker('run:retry:copy', 'retry', 'waiting', ago(31)),
      worker('run:retry:links', 'retry', 'completed', ago(23), ago(11)),
    ],
  })
  const sources = button(combined, 'Show Review')
  await combined.getByText('Read brief').waitFor()
  await combined.getByText('Read first draft').waitFor()
  assert.deepEqual(await durations(sources.first()), [])
  assert.deepEqual(await durations(sources), ['1m 20s', '1m 43s'])
  assert.deepEqual(await durations(sources.last()), ['1m 43s'])
  await page.clock.setFixedTime(now + 3000)
  await duration(combined, '34s').waitFor()
  assert.deepEqual(await durations(combined.getByRole('log')), ['1m 20s', '21s', '1m 46s', '34s', '12s'])
  assert.deepEqual(await durations(page.getByRole('region', { name: 'Review activity' })), ['34s', '12s'])
  await sources.last().click()
  await duration(inspector, '1m 46s').waitFor()
  assert.ok(await inspector.getByText('Read brief').isVisible())
  assert.deepEqual(await durations(inspector.getByRole('log')), ['21s', '34s', '12s'])

  await button(inspector, 'Usage').click()
  const usage = page.getByRole('dialog', { name: 'Usage' })
  const attempt = index => usage.getByRole('group', { name: 'Attempt ' + index, exact: true })
  await attempt(1).waitFor()
  assert.deepEqual(await durations(attempt(1)), [])
  assert.deepEqual(await durations(attempt(2)), ['1m 20s'])
  assert.deepEqual(await durations(attempt(3)), ['1m 41s'])
})

test('reopening a stopped run preserves measured durations and omits missing endpoints', async t => {
  const { page, combined, inspector } = await open(t, {
    run: { ...run, status: 'stopped', endedAt: ago(120) },
    progress: [{ nodeId: 'Review', status: 'stopped', startedAt: ago(180), endedAt: ago(120) }],
    activity: [
      { nodeId: 'Review', id: 'run:read', kind: 'tool', status: 'completed', text: 'Read draft', startedAt: ago(178), endedAt: ago(176) },
      { nodeId: 'Review', id: 'run:edit', kind: 'tool', status: 'failed', text: 'Edit draft', startedAt: ago(150) },
      { nodeId: 'Review', id: 'run:check', kind: 'tool', status: 'completed', text: 'Check links', endedAt: ago(130) },
    ],
  })
  await button(page, 'Activity').click()
  await duration(combined, '1m 57s').waitFor()
  assert.deepEqual(await durations(combined.getByRole('log')), ['1m 0s', '2s'])
  await button(combined, 'Show Review').click()
  await inspector.getByText('Check links').waitFor()
  assert.match(await inspector.innerText(), /Edit draft/)
  assert.deepEqual(await durations(inspector), ['1m 0s', '2s'])
})

test('Quick Chat keeps each turn and tool timed independently through the final reply', async t => {
  const tool = { id: 'read', text: 'Read draft', kind: 'tool', status: 'running', startedAt: ago(2) }
  const { page } = await open(t, {}, [{ id: 'chat', projectId: 'project', turns: [
    { text: 'Draft.', status: 'completed', reply: 'Drafted.', activity: [], startedAt: ago(94), endedAt: ago(23) },
    { text: 'Review.', status: 'waiting', reply: '', activity: [tool], startedAt: ago(9) },
  ] }])
  const name = 'Quick Chat for Example'
  await button(page, name).click()
  const log = page.getByRole('region', { name }).getByRole('log')
  await duration(log, '9s').waitFor()
  assert.deepEqual(await durations(log), ['1m 11s', '9s', '2s'])
  await page.clock.setFixedTime(now + 5000)
  await duration(log, '14s').waitFor()
  assert.deepEqual(await durations(log), ['1m 11s', '14s', '7s'])
  await page.evaluate(tool => {
    window.chatProgress({ ...tool, status: 'completed', endedAt: Date.now() - 3000 })
    window.chatProgress({ kind: 'timing', endedAt: Date.now() - 1000 })
    window.chatEnded()
  }, tool)
  await log.getByText('Done.', { exact: true }).waitFor()
  await page.clock.setFixedTime(now + 60_000)
  assert.deepEqual(await durations(log), ['1m 11s', '13s', '4s'])
})
