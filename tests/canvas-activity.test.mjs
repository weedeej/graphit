// After npm run build, run node tests/canvas-activity.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

const graph = {
  title: 'Publish',
  nodes: [
    { id: 'plan', title: 'Plan', instruction: 'Outline the changes.', x: 0, y: 128 },
    { id: 'code', title: 'Code', instruction: 'Update the home page and check its links.', x: 414, y: 0 },
    { id: 'docs', title: 'Docs', instruction: 'Write the release notes.', x: 414, y: 256 },
  ],
  edges: [{ source: 'plan', target: 'code' }, { source: 'plan', target: 'docs' }],
}
const progress = [
  { nodeId: 'plan', status: 'completed', output: 'Ready' },
  { nodeId: 'code', status: 'running' },
  { nodeId: 'docs', status: 'running' },
]
const index = new URL('../dist/index.html', import.meta.url).href

async function canvas(t) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const button = name => page.getByRole('button', { name, exact: true })
  const log = title => button(title).getByRole('region', { name: title + ' activity' })
  return { page, button, log }
}

test('parallel cards follow their own live updates and scroll independently below the title and instructions', async t => {
  const { page, button, log } = await canvas(t)
  const run = [...progress, 'pause', { nodeId: 'code', status: 'completed' }, { nodeId: 'docs', status: 'completed' }]
  await installCanvas(page, graph, [run, run])
  await page.addInitScript(() => {
    window.graphit.onActivity = callback => {
      window.publish = event => callback(event, 'canvas')
      return () => {}
    }
  })
  await page.goto(index)
  const publish = (...events) => page.evaluate(batch => batch.forEach(window.publish), events)
  const code = button('Code')
  const feed = log('Code')
  const tool = { id: 'first:read', nodeId: 'code', kind: 'tool', text: 'Read index.html', status: 'running' }
  await button('Run').click()
  await button('Stop').waitFor()
  await button('Activity').click()
  await publish(tool, { id: tool.id, nodeId: 'docs', kind: 'commentary', text: 'Drafting notes' })
  await feed.getByLabel('Running').waitFor()
  await log('Docs').getByText('Drafting notes').waitFor()
  await publish({ ...tool, status: 'completed' })
  await feed.getByLabel('Completed').waitFor()
  assert.equal(await feed.getByText(tool.text).count(), 1)
  assert.doesNotMatch(await feed.innerText(), /Drafting notes/)
  assert.doesNotMatch(await log('Docs').innerText(), /Read index.html/)

  const note = text => ({ id: 'first:' + text, nodeId: 'code', kind: 'commentary', text })
  await publish(...graph.nodes.map(node => note('Checking links to ' + node.title)), note('Checking links to Help'))
  await feed.getByText('Checking links to Help').waitFor()
  const scroll = () => feed.evaluate(el => ({ top: el.scrollTop, end: el.scrollHeight - el.clientHeight }))
  const { top, end } = await scroll()
  assert.ok(end > 0)
  assert.equal(top, end)
  const title = code.getByRole('heading', { name: 'Code' })
  const description = code.getByText(graph.nodes[1].instruction, { exact: true })
  const bounds = () => Promise.all([code, title, description, feed, button('Docs')].map(el => el.boundingBox()))
  const before = await bounds()
  const [card, heading, instructions, area, sibling] = before
  assert.ok(heading.y + heading.height <= instructions.y)
  assert.ok(instructions.y + instructions.height <= area.y)
  assert.ok(area.y + area.height <= card.y + card.height)
  assert.ok(card.y + card.height <= sibling.y)

  await feed.hover()
  await page.mouse.wheel(0, -end)
  await t.waitFor(async () => assert.equal((await scroll()).top, 0))
  await publish(note('Checking the sitemap'))
  await feed.getByText('Checking the sitemap').waitFor({ state: 'attached' })
  const updated = await scroll()
  assert.ok(updated.end > end)
  assert.equal(updated.top, 0)
  assert.deepEqual(await bounds(), before)

  await page.evaluate(() => window.finishRun())
  await button('Run').click()
  await button('Stop').waitFor()
  await publish({ ...tool, id: 'second:read', text: 'Read sitemap.xml' })
  await feed.getByText('Read sitemap.xml').waitFor()
  assert.doesNotMatch(await feed.innerText(), /Checking|Read index.html/)
  await page.getByRole('complementary', { name: 'Activity' }).getByText('Checking the sitemap').waitFor()
  await page.evaluate(() => window.finishRun())
})

test('reopening a running canvas restores only the active dispatch in the card', async t => {
  const { page, log } = await canvas(t)
  await installCanvas(page, graph)
  await page.addInitScript(progress => {
    window.graphit.connect = async () => {
      const session = await window.graphit.load()
      const doc = session.canvases[0]
      const run = { canvasId: doc.id, dispatchId: 'current', stopping: false }
      doc.progress = progress
      doc.activity = [
        { nodeId: 'code', id: 'earlier:step', kind: 'commentary', text: 'Old attempt' },
        { nodeId: 'code', id: 'current:step', kind: 'commentary', text: 'Current attempt' },
      ]
      return { ...session, live: { runs: [run], chats: [], steers: [], prompts: [] } }
    }
  }, progress)
  await page.goto(index)
  await log('Code').getByText('Current attempt').waitFor()
  assert.doesNotMatch(await log('Code').innerText(), /Old attempt/)
  await page.getByRole('complementary', { name: 'Activity' }).getByText('Old attempt').waitFor()
})
