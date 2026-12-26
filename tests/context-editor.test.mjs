import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { launchMentions } from './mention-bridge.mjs'

const rule = 'Preserve published URLs.'
const decision = 'Use sentence case.'
const unrelated = /File closed tickets|Compare revenue|Archive only|Forecast only/
const button = (panel, name) => panel.getByRole('button', { name, exact: true })

// Keep the first chat request in flight across the window close. Once the
// replacement window is ready, the usual local agent handles all messages.
function pausedAgent() {
  const fs = require('node:fs')
  if (fs.existsSync('resume')) return require('../app-server')
  const watcher = fs.watch('.', (_, name) => {
    if (name !== 'resume') return
    watcher.close()
    require('../app-server')
  })
  fs.writeFileSync('waiting', '')
}

async function fixture(t, { pauseChat = false } = {}) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-context-')))
  let app
  t.after(async () => {
    await app?.close()
    rmSync(profile, { recursive: true, force: true, maxRetries: 10 })
  })
  const website = join(profile, 'Website')
  const reports = join(profile, 'Reports')
  mkdirSync(website)
  mkdirSync(reports)
  writeFileSync(join(website, 'AGENTS.md'), rule)
  writeFileSync(join(reports, 'AGENTS.md'), 'Forecast only')
  const source = { canvasId: 'guide', nodeId: 'outline' }
  const pins = [
    { id: 'style', source, kind: 'decision', scope: 'project', text: decision, revision: 1 },
    { id: 'archive', source, kind: 'reference', scope: 'canvas', text: 'Archive only', revision: 1 },
  ]
  const projects = [{ id: 'site', folder: website, pins }, { id: 'reports', folder: reports }]
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects, canvases: ['release', 'guide', 'budget'], tabs: ['release', 'budget'], activeId: 'release',
  }))
  const canvas = (id, projectId, title, nodes, edges = []) => {
    const folder = join(profile, 'canvases', id)
    mkdirSync(folder, { recursive: true })
    const graph = { title, nodes, edges, startId: nodes[0].id }
    writeFileSync(join(folder, 'canvas.json'), JSON.stringify({ id, projectId, graph, progress: [], activity: [] }))
  }
  canvas('release', 'site', 'Release', [
    { id: 'draft', title: 'Draft', instruction: 'Draft the notes', x: 0, y: 0 },
    { id: 'review', title: 'Review', instruction: 'Check the draft', writeScope: [], x: 414, y: 0 },
  ], [{ source: 'draft', target: 'review' }])
  canvas('guide', 'site', 'Handbook', [
    { id: 'outline', title: 'Outline', instruction: 'Lead with changes', x: 0, y: 0 },
    { id: 'archive', title: 'Archive', instruction: 'File closed tickets', x: 414, y: 0 },
  ])
  canvas('budget', 'reports', 'Budget', [
    { id: 'outline', title: 'Forecast', instruction: 'Compare revenue', x: 0, y: 0 },
  ])
  if (pauseChat) writeFileSync(join(website, 'app-server'), '(' + pausedAgent.toString() + ')()')
  app = await launchMentions(profile, pauseChat ? profile : website)
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  const page = await app.firstWindow()
  await page.getByRole('tab', { name: 'Release', selected: true }).waitFor()
  function input(turn) {
    const text = readFileSync(join(website, 'input-' + turn), 'utf8')
    assert.doesNotMatch(text, unrelated)
    assert.equal(readFileSync(join(website, 'AGENTS.md'), 'utf8'), rule)
    return text
  }
  return { app, page, website, input }
}

async function connectOutline(panel) {
  await button(panel, 'Context').click()
  const context = panel.getByRole('dialog', { name: 'Context' })
  await context.getByText(/AGENTS\.md$/).click()
  await context.getByText(rule, { exact: true }).waitFor()
  await context.getByLabel('Inherited', { exact: true }).waitFor()
  assert.equal(await context.getByRole('button', { name: /Detach .*AGENTS\.md/ }).count(), 0)
  await button(context, 'Detach ' + decision).waitFor()
  assert.match(await context.innerText(), /Project decision .*Handbook .*Outline/)
  assert.doesNotMatch(await context.innerText(), unrelated)
  await button(context, 'Add reference').click()
  await button(context, 'Connect Outline').waitFor()
  assert.equal(await context.getByRole('button', { name: /Connect (Budget|Forecast)/ }).count(), 0)
  await button(context, 'Connect Outline').click()
  await button(context, 'Detach Outline').waitFor()
  assert.match(await context.innerText(), /Linked node .*Handbook .*Snapshot only/)
  return context
}

test('a node can inspect and detach context without dropping its dependency or changing write permissions', async t => {
  const { page, input } = await fixture(t)
  const inspector = page.getByRole('complementary', { name: 'Node' })
  async function run() {
    await button(page, 'Run').click()
    await page.getByRole('button', { name: /2 \/ 2/ }).waitFor()
    await button(page, 'Run').waitFor()
    const text = input(1)
    const { currentNode, graphPosition, upstream } = JSON.parse(text.split('\n')[0])
    assert.equal(currentNode.instruction, 'Check the draft')
    assert.deepEqual(graphPosition.parents, ['draft'])
    assert.match(text, /Do not write any files/)
    assert.ok(text.includes(decision))
    return { text, upstream }
  }
  await button(page, 'Review').click()
  const context = await connectOutline(inspector)
  await context.getByText('Outline', { exact: true }).click()
  await context.getByText('Lead with changes', { exact: true }).waitFor()
  const first = await run()
  assert.match(first.text, /Lead with changes/)
  assert.deepEqual(first.upstream.map(row => row.output), ['Received 1'])

  await button(page, 'Review').click()
  await button(inspector, 'Context').click()
  await context.getByText('Draft output', { exact: true }).click()
  await context.getByText('Received 1', { exact: true }).waitFor()
  assert.match(await context.innerText(), /Direct parent .*Included/)
  await button(context, 'Detach Draft output').click()
  await button(context, 'Detach Outline').click()
  const next = await run()
  assert.deepEqual(next.upstream, [])
  assert.doesNotMatch(next.text, /Lead with changes|Received 1/)
})

test('Quick Chat keeps context across a window reconnect and resets it on Close chat', async t => {
  const { app, page, website, input } = await fixture(t, { pauseChat: true })
  const name = 'Quick Chat for Website'
  async function openChat(window) {
    await window.getByRole('tab', { selected: true }).waitFor()
    if (!await button(window, name).isVisible()) await button(window, 'Show sidebar').click()
    await button(window, name).click()
    return window.getByRole('region', { name })
  }
  let chat = await openChat(page)
  async function send(message) {
    const field = chat.getByRole('textbox', { name: 'Message' })
    await field.click()
    await field.fill(message)
    await field.press('Enter')
  }
  async function received(turn) {
    await chat.getByRole('log').getByText('Received ' + turn, { exact: true }).waitFor()
    await button(chat, 'Send message').waitFor()
    return input(turn)
  }
  await button(chat, 'Write scope').click()
  await button(chat, 'No writes').click()
  await connectOutline(chat)
  await send('Check the outline')
  await t.waitFor(() => assert.ok(existsSync(join(website, 'waiting'))))
  const win = await app.browserWindow(page)
  await Promise.all([page.waitForEvent('close'), win.evaluate(window => window.close())])
  const opened = app.waitForEvent('window')
  await app.evaluate(({ app }) => app.emit('activate'))
  const reconnected = await opened
  chat = await openChat(reconnected)
  await chat.getByRole('log').getByText('Check the outline', { exact: true }).waitFor()
  await button(chat, 'Context').click()
  const context = chat.getByRole('dialog', { name: 'Context' })
  assert.ok(await button(context, 'Detach Outline').isDisabled())
  writeFileSync(join(website, 'resume'), '')
  const first = await received(1)
  assert.match(first, /Lead with changes/)
  assert.ok(first.includes(decision))

  await send('Check the same source')
  const restored = await received(2)
  assert.match(restored, /Lead with changes/)
  assert.match(restored, /Do not write any files/)
  await button(chat, 'Context').click()
  await button(context, 'Detach Outline').click()
  await button(context, 'Detach ' + decision).click()
  await send('Check again')
  const next = await received(3)
  assert.doesNotMatch(next, /Lead with changes|Use sentence case/)
  assert.match(next, /Do not write any files/)

  await button(chat, 'Context').click()
  await button(context, 'Add reference').click()
  await button(context, 'Connect Outline').click()
  await button(context, 'Detach Outline').waitFor()
  await button(chat, 'Close chat').click()
  chat = await openChat(reconnected)
  await send('Start over')
  const fresh = await received(1)
  assert.ok(fresh.includes(decision))
  assert.doesNotMatch(fresh, /Lead with changes/)
})
