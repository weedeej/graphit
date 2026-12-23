// After npm run build, run node tests/canvas-mentions.test.mjs from the project root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

// Save the input received by the local agent without echoing canvas data into the conversation.
function appServer() {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = 'chat'
  let turns = 0
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    if (method !== 'turn/start') return send({ id, result: {} })
    const turnId = String(++turns)
    require('node:fs').writeFileSync('input-' + turnId, params.input.map(item => item.text).join('\n'))
    const item = { id: turnId, type: 'agentMessage', phase: 'final_answer', text: 'Received ' + turnId }
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    send({ method: 'item/completed', params: { threadId, turnId, item } })
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  })
}

test('Quick Chat marks current and open canvases and sends only the selected references', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-mentions-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'profile')
  const website = join(root, 'Website')
  const reports = join(root, 'Reports')
  for (const folder of [profile, website, reports]) mkdirSync(folder)
  writeFileSync(join(website, 'app-server'), '(' + appServer.toString() + ')()')

  // The same title on two tabs makes the selected canvas identity matter.
  const canvases = [
    ['draft', 'website', 'Release Notes', 'Draft changes'],
    ['published', 'website', 'Release Notes', 'Summarize shipped changes'],
    ['backlog', 'website', 'Backlog', 'Prioritize issues'],
    ['forecast', 'reports', 'Forecast', 'Compare revenue'],
  ]
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [{ id: 'website', folder: website }, { id: 'reports', folder: reports }],
    canvases: canvases.map(([id]) => id), tabs: ['draft', 'published', 'forecast'], activeId: 'draft',
  }))
  for (const [id, projectId, title, instruction] of canvases) {
    const folder = join(profile, 'canvases', id)
    mkdirSync(folder, { recursive: true })
    const nodes = [{ id: 'task', title: 'Review', instruction, x: 0, y: 0 }]
    writeFileSync(join(folder, 'canvas.json'), JSON.stringify({
      id, projectId, graph: { title, nodes, edges: [] }, activity: [], progress: [],
    }))
  }

  const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  const app = await _electron.launch({
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    args: ['.', '--user-data-dir=' + profile], env,
  })
  try {
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    const page = await app.firstWindow()
    const button = name => page.getByRole('button', { name, exact: true })
    const sidebar = page.getByRole('navigation', { name: 'Projects' })
    const showSidebar = async () => {
      if (!await sidebar.isVisible()) await button('Show sidebar').click()
    }
    await page.getByRole('tab', { selected: true }).waitFor()
    await showSidebar()
    const name = 'Quick Chat for Website'
    await button(name).click()
    const chat = page.getByRole('region', { name })
    const log = chat.getByRole('log')
    const input = chat.getByRole('textbox', { name: 'Message' })
    const list = chat.getByRole('listbox', { name: 'Canvases' })
    const option = (name, selected) => list.getByRole('option', { name, exact: true, selected })
    const sent = async turn => {
      await log.getByText('Received ' + turn, { exact: true }).waitFor()
      return readFileSync(join(website, 'input-' + turn), 'utf8')
    }

    await input.fill(' today')
    await input.press('Home')
    await input.pressSequentially('Review @')
    await list.waitFor()
    assert.equal(await list.getByRole('option').count(), 3)
    assert.ok(await option('Release Notes Current In tabs').isVisible())
    assert.ok(await option('Release Notes In tabs').isVisible())
    assert.ok(await option('Backlog').isVisible())
    await input.pressSequentially('re')
    assert.equal(await option('Backlog').count(), 0)
    await option('Release Notes In tabs').click()
    assert.equal(await input.inputValue(), 'Review @Release Notes today')
    await input.press('Enter')
    const review = await sent(1)
    assert.match(review, /Review @Release Notes today/)
    assert.match(review, /Summarize shipped changes/)
    assert.doesNotMatch(review, /Draft changes|Prioritize issues|Compare revenue/)
    assert.ok(await log.getByText('Review @Release Notes today', { exact: true }).isVisible())
    assert.doesNotMatch(await log.innerText(), /Summarize shipped changes/)

    await input.fill('Check @re')
    await input.press('ArrowDown')
    assert.ok(await option('Release Notes In tabs', true).isVisible())
    await input.press('ArrowUp')
    assert.ok(await option('Release Notes Current In tabs', true).isVisible())
    assert.equal(await input.inputValue(), 'Check @re')
    await input.fill('Check @back')
    await option('Backlog').waitFor()
    await input.press('Enter')
    assert.equal((await input.inputValue()).trim(), 'Check @Backlog')
    await input.press('Enter')
    const check = await sent(2)
    assert.match(check, /Prioritize issues/)
    assert.doesNotMatch(check, /Draft changes|Summarize shipped changes|Compare revenue/)

    await sidebar.getByRole('button', { name: 'Backlog' }).click()
    await page.getByRole('tab', { name: 'Backlog', selected: true }).waitFor()
    await showSidebar()
    await input.fill('Ask @')
    await option('Backlog Current In tabs').click()
    await input.press('ControlOrMeta+a')
    await input.press('Backspace')
    await input.fill('Ask @Backlog')
    await list.waitFor()
    await input.press('Escape')
    await list.waitFor({ state: 'hidden' })
    await input.press('Enter')
    assert.equal(await sent(3), 'Ask @Backlog')
  } finally {
    await app.close()
  }
})
