// After building, run node tests/activity-presentation.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'

test('activity shows only confirmed path counts and keeps failed actions and guidance distinct', async t => {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.addInitScript(() => {
    const project = { id: 'project', folder: 'C:\\Projects\\Example' }
    const node = { id: 'draft', title: 'Draft', instruction: 'Draft notes.', x: 0, y: 0 }
    const graph = { title: 'Release', nodes: [node], edges: [] }
    const run = { canvasId: 'canvas', graph, dispatchId: 'live', status: 'running' }
    const edit = { id: 'live:edit', nodeId: node.id, kind: 'tool', text: 'Edit draft.md', status: 'running' }
    const canvas = { id: run.canvasId, projectId: project.id, graph, run, activity: [edit],
      progress: [{ nodeId: node.id, status: 'running' }] }
    const path = 'C:\\private\\draft.md'
    const activity = [
      { id: 'check', kind: 'tool', text: 'Run git status', status: 'completed' },
      { id: 'note', kind: 'commentary', text: 'Checking the draft.' },
      { id: 'user', kind: 'steer', text: 'Move the draft.' },
      { id: 'peer', kind: 'steer', sender: 'Review', text: 'Keep the name.' },
      { id: 'move', kind: 'tool', text: 'Edit draft.md', status: 'completed',
        editedPaths: [path, 'C:\\private\\notes\\draft.md', path, '', 'private/relative.md'] },
    ]
    const chat = { id: 'chat', projectId: project.id, manual: false,
      turns: [{ text: 'Check notes.', activity, reply: 'Done.', status: 'completed' }] }
    window.graphit = {
      connect: async () => ({
        projects: [project], canvases: [canvas], tabs: [canvas.id], activeId: canvas.id,
        live: { runs: [{ canvasId: canvas.id, dispatchId: run.dispatchId, stopping: false }],
          prompts: [], steers: [], chats: [chat] },
      }),
      onProgress: () => () => {},
      onChatProgress: () => () => {},
      onActivity: publish => {
        window.finishEdit = () => {
          publish({ ...edit, status: 'completed', editedPaths: [path] }, canvas.id)
          publish({ nodeId: node.id, id: 'live:test', kind: 'tool', text: 'Run npm test', status: 'failed' }, canvas.id)
        }
        return () => {}
      },
    }
  })
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  const card = page.getByRole('region', { name: 'Draft activity' })
  const panel = name => page.getByRole('complementary', { name }).getByRole('log')
  const status = (log, name) => log.getByRole('img', { name, exact: true })
  await status(card, 'Running').waitFor()
  assert.equal(await card.innerText(), 'Edit draft.md')
  await page.evaluate(() => window.finishEdit())

  async function checkEdit(log) {
    await status(log, 'Completed').waitFor()
    assert.equal(await status(log, 'Running').count(), 0)
    assert.ok(await status(log, 'Failed').isVisible())
    const action = await log.getByText('Edit draft.md', { exact: true }).boundingBox()
    const result = await log.getByText('1 path changed', { exact: true }).boundingBox()
    assert.ok(result.x > action.x && result.y >= action.y + action.height, 'Result is indented below the action')
    assert.doesNotMatch(await log.ariaSnapshot(), /private/)
  }
  await checkEdit(card)
  assert.equal((await card.innerText()).replace(/\s+/g, ' '), 'Edit draft.md 1 path changed Run npm test')
  await checkEdit(panel('Activity'))
  await page.getByRole('button', { name: 'Show Draft' }).click()
  await checkEdit(panel('Node'))

  const name = 'Quick Chat for Example'
  await page.getByRole('button', { name }).click()
  const log = page.getByRole('region', { name }).getByRole('log')
  const text = (await log.innerText()).replace(/\s+/g, ' ')
  assert.match(text, /Run git status Checking the draft\./)
  assert.match(text, /You steered Move the draft\./)
  assert.match(text, /Message from Review Keep the name\./)
  assert.match(text, /Edit draft\.md 2 paths changed/)
  assert.doesNotMatch(await log.ariaSnapshot(), /private/)
})
