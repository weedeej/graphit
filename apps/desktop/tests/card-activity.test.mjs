// Run node tests/card-activity.test.mjs with Playwright Chromium installed.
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

const task = (id, x, y, instruction = id + ' release notes.') => ({ id, title: id, instruction, x, y })
const graph = {
  title: 'Release',
  nodes: [
    task('Draft', 0, 128, 'Draft the introduction. Add links.'),
    task('Review', 414, 0), task('Check', 414, 256), task('Publish', 828, 128),
  ],
  edges: [
    { source: 'Draft', target: 'Review' }, { source: 'Draft', target: 'Check' },
    { source: 'Review', target: 'Publish' }, { source: 'Check', target: 'Publish' },
  ],
}
const attempt = (nodeId, attemptId, status = 'completed', stepIndex) => ({ nodeId, attemptId, status, stepIndex })
const note = (nodeId, id, text) => ({ nodeId, id, kind: 'commentary', text })
const done = (nodeId, output) => ({ nodeId, status: 'completed', output })

async function openCards(t, { run, ...saved }) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
  await installCanvas(page, graph)
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.evaluate(async ({ run, saved }) => {
    const session = await window.graphit.load()
    const canvas = session.canvases[0]
    Object.assign(canvas, saved)
    canvas.run = { ...run, graph: canvas.graph, canvasId: canvas.id }
    if (run.status === 'running') {
      session.live = {
        runs: [{ canvasId: canvas.id, dispatchId: run.dispatchId, stopping: false }],
        prompts: [], steers: [], chats: [],
      }
    }
    window.graphit.connect = async () => session
    window.graphit.onProgress = send => { window.progress = event => send(event, canvas.id); return () => {} }
    window.graphit.onUsage = send => { window.usage = event => send(event, canvas.id); return () => {} }
    window.graphit.onActivity = send => { window.activity = event => send(event, canvas.id); return () => {} }
  }, { run, saved })
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const button = name => page.getByRole('button', { name, exact: true })
  const log = name => button(name).getByRole('region', { name: name + ' activity' })
  await button('Draft').waitFor()
  return { page, button, log }
}

test('reconnecting to parallel work keeps the completed parent, live siblings and idle child separate', async t => {
  const tool = { nodeId: 'Check', id: 'resume:links:item', kind: 'tool', status: 'running', text: 'Check links' }
  const { page, button, log } = await openCards(t, {
    run: { mode: 'resume', status: 'running', dispatchId: 'resume' },
    progress: [done('Draft', 'Draft ready.'), { nodeId: 'Review', status: 'running' }, { nodeId: 'Check', status: 'running' }],
    usageAttempts: [
      attempt('Publish', 'obsolete'), attempt('Draft', 'writing'), attempt('Review', 'interrupted', 'stopped'),
      attempt('Review', 'reading', 'running'), attempt('Check', 'links', 'running'),
    ],
    activity: [
      note('Publish', 'older:obsolete:item', 'Published an earlier draft.'),
      note('Draft', 'first:writing:item', 'Writing the introduction.'),
      note('Review', 'first:interrupted:item', 'Superseded review.'),
      note('Review', 'resume:reading:item', 'Reading the draft.'), tool,
      { nodeId: 'Review', id: 'resume:reading:answer', kind: 'prompt-reply', text: '' },
      { nodeId: 'Review', id: 'resume:guidance', kind: 'steer', text: 'Check examples.' },
    ],
  })
  assert.equal(await log('Publish').count(), 0)
  assert.equal(await log('Draft').innerText(), 'Writing the introduction.')
  assert.equal(await log('Check').innerText(), 'Check links')
  assert.ok(await log('Check').getByLabel('Running').isVisible())
  assert.equal((await log('Review').innerText()).replace(/\s+/g, ' '), 'Reading the draft. You answered You steered Check examples.')

  await page.evaluate(entry => {
    window.activity(entry)
    window.usage({ nodeId: 'Check', attemptId: 'links', status: 'completed' })
    window.progress({ nodeId: 'Check', status: 'completed', output: 'Links verified.' })
  }, note('Review', 'resume:reading:item', 'Reading examples.'))
  await button('Check').getByText('Links verified.').waitFor()
  assert.equal(await log('Check').innerText(), 'Check links')
  assert.equal(await log('Check').getByLabel('Running').count(), 0)
  assert.equal((await log('Review').innerText()).replace(/\s+/g, ' '), 'Reading examples. You answered You steered Check examples.')
})

test('a quiet retry clears its previous activity without clearing a completed sibling or reusing old history', async t => {
  const { page, button, log } = await openCards(t, {
    run: { mode: 'run', status: 'completed', dispatchId: 'first' },
    progress: [
      done('Draft', 'Draft ready.'), done('Review', 'Approved.'), done('Check', 'No broken links.'), done('Publish', 'Posted.'),
    ],
    usageAttempts: [
      attempt('Draft', 'writing'), attempt('Review', 'reading'), attempt('Check', 'links'), attempt('Publish', 'posting'),
    ],
    activity: [
      note('Review', 'first:reading:item', 'Reviewing changes.'),
      note('Check', 'first:links:item', 'Checking links.'),
      note('Publish', 'first:posting:item', 'Posting release notes.'),
    ],
  })
  assert.equal(await log('Review').innerText(), 'Reviewing changes.')
  assert.equal(await log('Publish').innerText(), 'Posting release notes.')
  await page.evaluate(() => {
    window.graphit.run = (_graph, _canvasId, mode) => new Promise(resolve => {
      const nodeId = mode.retry
      const attemptId = 'silent'
      window.progress({ nodeId, status: 'running' })
      window.usage({ nodeId, attemptId, status: 'running' })
      window.finish = () => {
        window.usage({ nodeId, attemptId, status: 'completed' })
        window.progress({ nodeId, status: 'completed', output: 'Approved again.' })
        resolve()
      }
    })
  })
  await button('Review').getByRole('heading', { name: 'Review' }).click()
  await button('Retry node').click()
  await button('Review').getByLabel('In progress').waitFor()
  assert.equal(await log('Review').count(), 0)
  assert.equal(await log('Publish').count(), 0)
  assert.equal(await log('Check').innerText(), 'Checking links.')
  await page.evaluate(() => window.finish())
  await button('Review').getByText('Approved again.').waitFor()
  assert.equal(await log('Review').count(), 0)
  assert.equal(await log('Publish').count(), 0)
  assert.equal(await log('Check').innerText(), 'Checking links.')
  assert.ok(await page.getByRole('log').getByText('Reviewing changes.').isVisible())
})

test('a restored handoff shows its retained work and replacement step without the abandoned attempt', async t => {
  const first = { focus: 'Draft the introduction.', status: 'completed', attemptId: 'intro', output: 'Introduction ready.' }
  const last = { focus: 'Add links.', status: 'completed', attemptId: 'fixed', output: 'Links ready.' }
  const handoff = { summary: 'Outline ready.', steps: [first, last] }
  const { log } = await openCards(t, {
    run: { mode: 'resume', status: 'interrupted', dispatchId: 'resume' },
    progress: [{ ...done('Draft', first.output + '\n\n' + last.output), handoff }],
    usageAttempts: [
      attempt('Draft', 'source'), attempt('Draft', 'intro', 'completed', 0),
      attempt('Draft', 'missing', 'failed', 1), attempt('Draft', 'fixed', 'completed', 1),
    ],
    activity: [
      note('Draft', 'first:source:item', 'Outlining.'),
      { nodeId: 'Draft', id: 'first:intro', kind: 'tool', text: first.focus, status: 'completed' },
      note('Draft', 'first:summary', first.output),
      { nodeId: 'Draft', id: 'first:missing', kind: 'tool', text: last.focus, status: 'failed' },
      note('Draft', 'first:missing:item', 'Following an obsolete link.'),
      note('Draft', 'first:failure', 'Unable to add links.'),
      { nodeId: 'Draft', id: 'resume:fixed', kind: 'tool', text: last.focus, status: 'completed' },
      note('Draft', 'resume:fixed:item', 'Checking the new link.'),
      note('Draft', 'resume:summary', last.output),
    ],
  })
  assert.equal((await log('Draft').innerText()).replace(/\s+/g, ' '),
    'Outlining. Draft the introduction. Introduction ready. Add links. Checking the new link. Links ready.')
})
