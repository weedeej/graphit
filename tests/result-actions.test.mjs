// After npm run build, run node tests/result-actions.test.mjs from the project root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

const output = '## Review\n\n**Missing footer** in print.\n\n**Missing footer** in preview. See [review.ts](src/review.ts:2).'
const activity = [
  { nodeId: 'review', id: 'lint', kind: 'tool', status: 'completed', text: 'Run npm lint' },
  { nodeId: 'review', id: 'test', kind: 'tool', status: 'failed', text: 'Run npm test' },
]

// The isolated project doubles as the working directory for this stand-in app-server.
function appServer() {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = 'chat'
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    if (method !== 'turn/start') return send({ id, result: {} })
    const turnId = 'turn'
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    const item = { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Check **page margins**.' }
    send({ method: 'item/completed', params: { threadId, turnId, item } })
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  })
}

async function openProject(t) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-results-')))
  let app
  t.after(async () => {
    await app?.close()
    rmSync(profile, { recursive: true, force: true, maxRetries: 10 })
  })
  const project = { id: 'site', folder: join(profile, 'Website') }
  mkdirSync(join(project.folder, 'src'), { recursive: true })
  writeFileSync(join(project.folder, 'src', 'review.ts'), '// Preview\nexport const footer = false\n')
  writeFileSync(join(project.folder, 'app-server'), '(' + appServer.toString() + ')()')
  const id = 'report'
  const folder = join(profile, 'canvases', id)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [project], canvases: [id], tabs: [id], activeId: id,
  }))
  const node = { id: 'review', title: 'Inspect pages', instruction: 'Check the pages.', x: 0, y: 0 }
  const path = join(folder, 'canvas.json')
  writeFileSync(path, JSON.stringify({
    id, projectId: project.id, graph: { title: 'Report', nodes: [node], edges: [] },
    progress: [{ nodeId: node.id, status: 'completed', output }], activity,
  }))
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  app = await _electron.launch({
    cwd: fileURLToPath(new URL('..', import.meta.url)), args: ['.', '--user-data-dir=' + profile], env,
  })
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  const page = await app.firstWindow()
  await page.getByRole('tab', { name: 'Report', selected: true }).waitFor()
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const saved = () => JSON.parse(readFileSync(path, 'utf8'))
  const canvases = () => page.evaluate(async () => (await window.graphit.load()).canvases)
  return { page, inspector, saved, canvases }
}

const button = (panel, name) => panel.getByRole('button', { name, exact: true })
const field = (panel, name) => panel.getByRole('textbox', { name, exact: true })
const result = panel => panel.getByRole('group', { name: 'Result', exact: true })

async function annotate(panel, note) {
  await panel.getByRole('strong').last().selectText()
  await button(panel, 'Annotate passage').click()
  await field(panel, 'Annotation').fill(note)
  await button(panel, 'Save annotation').click()
  await panel.getByText(note, { exact: true }).waitFor()
}

test('a node keeps the selected passage, its source and plain output separate from a cancelled draft', async t => {
  const { page, inspector, saved, canvases } = await openProject(t)
  await button(page, 'Inspect pages').click()
  const panel = result(inspector)
  // The filename is a link label. Only its destination is a source, even with the entire reply selected.
  for (const selected of [false, true]) {
    if (selected) {
      await button(panel, 'Select output').click()
      assert.match(await page.evaluate(() => getSelection().toString()), /Missing footer[\s\S]*src\/review\.ts:2/)
    }
    await button(panel, 'Open source').click()
    await panel.getByText('export const footer = false').waitFor()
    await button(panel, 'Close source').click()
  }

  const note = 'Check the preview first.'
  await annotate(panel, note)
  await page.reload()
  await button(page, 'Inspect pages').click()
  await panel.getByText(note, { exact: true }).waitFor()
  await button(panel, 'Plain text').click()
  await button(panel, 'Select output').click()
  assert.equal(await page.evaluate(() => getSelection().toString()), output)
  await button(panel, 'Follow up').click()
  assert.equal(await panel.getByRole('figure').getByRole('blockquote').textContent(), output)
  await button(panel, 'Cancel').click()

  // The same words occur twice. Showing the passage should restore the annotated occurrence.
  await button(panel, 'Show passage').click()
  const phrase = panel.getByRole('strong').last()
  await page.waitForFunction(() => getSelection().toString() === 'Missing footer')
  assert.ok(await phrase.evaluate(element => getSelection().containsNode(element, true)))
  await button(panel, 'Follow up on annotation').click()
  const evidence = panel.getByRole('figure')
  assert.equal(await evidence.getByRole('blockquote').textContent(), 'Missing footer')
  assert.ok(await evidence.getByText(note).isVisible())
  await field(panel, 'Follow-up instructions').fill('Check the preview stylesheet.')
  assert.equal((await canvases()).length, 1)
  await button(panel, 'Cancel').click()
  await field(panel, 'Follow-up instructions').waitFor({ state: 'hidden' })
  assert.equal((await canvases()).length, 1)
  assert.equal(saved().progress[0].output, output)
  assert.deepEqual(saved().activity, activity)
})

test('a failed check becomes a focused proposal only on request and still needs review', async t => {
  const { page, inspector, saved, canvases } = await openProject(t)
  await button(page, 'Inspect pages').click()
  const log = inspector.getByRole('log')
  await button(log, 'Follow up on failed check').click()
  const instructions = 'Investigate the failing test.'
  await field(log, 'Follow-up instructions').fill(instructions)
  await button(page, 'Activity').click()
  const feed = page.getByRole('complementary', { name: 'Activity' })
  assert.equal(await field(feed, 'Follow-up instructions').inputValue(), instructions)
  assert.equal((await canvases()).length, 1)
  await button(feed, 'Propose follow-up').click()
  const pending = page.getByRole('tab').filter({ hasText: 'Pending' })
  await pending.waitFor()
  assert.equal(saved().progress[0].output, output)
  assert.deepEqual(saved().activity, activity)

  await pending.click()
  await button(page, 'Accept canvas').waitFor()
  assert.ok(!await button(page, 'Run').isVisible())
  await page.getByRole('article').click()
  assert.equal(await field(inspector, 'Instructions').inputValue(), instructions)
  await inspector.getByText('Run npm test', { exact: true }).waitFor()
  assert.doesNotMatch(await inspector.innerText(), /Run npm lint|Missing footer/)
  await button(inspector, 'Accept node').click()
  await button(page, 'Run').waitFor()
  const [original, proposal] = await canvases()
  assert.equal(proposal.projectId, original.projectId)
  assert.deepEqual(proposal.progress, [])
  assert.ok(await inspector.getByText('Run npm test', { exact: true }).isVisible())
})

test('Quick Chat annotations survive minimizing and disappear on close without saving to the canvas', async t => {
  const { page, canvases } = await openProject(t)
  const name = 'Quick Chat for Website'
  if (!await button(page, name).isVisible()) await button(page, 'Show sidebar').click()
  await button(page, name).click()
  const chat = page.getByRole('region', { name })
  const input = field(chat, 'Message')
  await input.fill('What else should I check?')
  await input.press('Enter')
  const panel = result(chat)
  const note = 'Use the print stylesheet.'
  await annotate(panel, note)
  await button(chat, 'Minimize chat').click()
  await button(page, 'Chat for Website').click()
  await panel.getByText(note, { exact: true }).waitFor()
  await button(panel, 'Follow up on annotation').click()
  await field(panel, 'Follow-up instructions').fill('Inspect the spacing.')
  await button(chat, 'Close chat').click()
  await chat.waitFor({ state: 'hidden' })
  await button(page, name).click()
  await input.waitFor()
  assert.equal(await panel.count(), 0)
  const docs = await canvases()
  assert.equal(docs.length, 1)
  assert.doesNotMatch(JSON.stringify(docs), /print stylesheet|page margins|Inspect the spacing/)
})
