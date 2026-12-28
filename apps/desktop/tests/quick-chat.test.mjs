// Run node tests/quick-chat.test.mjs against dist or GRAPHIT_TEST_DIST.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'
import { seedExample } from './example.mjs'

// GRAPHIT_CODEX points at Node, so "app-server --stdio" runs this fixture in the actual project.
function appServer() {
  const { basename } = require('node:path')
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = 'chat'
  const messages = []
  // Arm each pause before sending the updates the test will inspect.
  async function waitForFile(name) {
    for await (const { filename } of require('node:fs/promises').watch('.', { persistent: false })) {
      if (filename === name) return
    }
  }
  require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') {
      messages.length = 0
      if (!params.ephemeral || params.cwd !== process.cwd()) {
        return send({ id, error: { message: 'Expected a temporary thread in the project folder' } })
      }
      return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    }
    if (method !== 'turn/start') return send({ id, result: {} })
    messages.push(params.input[0].text)
    const turnId = String(messages.length)
    const text = basename(process.cwd()) + ' heard ' + messages.join(' then ')
    const item = { id: turnId, type: 'agentMessage', phase: 'final_answer', text }
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    if (params.input[0].text === 'Wait until closed') return
    if (params.input[0].text === 'Check the branch') {
      const event = (method, data) => send({ method, params: { threadId, turnId, ...data } })
      const note = { id: 'note', type: 'agentMessage', phase: 'commentary', text: '' }
      const withdrawn = { ...note, id: 'withdrawn' }
      const command = { id: 'cmd', type: 'commandExecution', command: 'git status --short' }
      const run = waitForFile('run')
      event('item/started', { item: note })
      event('item/agentMessage/delta', { itemId: note.id, delta: 'Checking' })
      event('item/agentMessage/delta', { itemId: note.id, delta: ' local changes.' })
      event('item/started', { item: withdrawn })
      event('item/agentMessage/delta', { itemId: withdrawn.id, delta: 'Temporary update' })
      await run

      const answer = waitForFile('answer')
      event('item/completed', { item: { ...note, text: 'Checking local changes.' } })
      event('item/completed', { item: {
        ...withdrawn, text: 'Hidden details', moderation: { display: { mode: 'hide' } },
      } })
      event('item/started', { item: { ...command, status: 'inProgress' } })
      event('item/commandExecution/outputDelta', { itemId: command.id, delta: 'private output' })
      await answer

      const finish = waitForFile('finish')
      event('item/completed', { item: { ...command, status: 'completed', exitCode: 0 } })
      event('item/started', { item: { ...item, text: '' } })
      event('item/agentMessage/delta', { itemId: item.id, delta: '## Branch' })
      event('item/agentMessage/delta', { itemId: item.id, turnId: 'other', delta: ' unrelated' })
      event('item/agentMessage/delta', { itemId: item.id, delta: ' overview' })
      await finish
      item.text = '## Branch overview\n\n- **Clean** on `main`\n\n```sh\ngit status\n```\n\n' +
        '<button>Injected</button> [Unsafe](javascript:unsafe)'
    }
    send({ method: 'item/completed', params: { threadId, turnId, item } })
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  })
}

test('Quick Chat opens above the canvas, keeps the clicked project chat when hidden and forgets it on close', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-chat-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'profile')
  const website = join(root, 'Website')
  const reports = join(root, 'Reports')
  for (const folder of [profile, website, reports]) mkdirSync(folder)
  seedExample(profile, website)
  for (const folder of [website, reports]) {
    writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  }
  const read = (...path) => JSON.parse(readFileSync(join(profile, ...path), 'utf8'))
  const savedLibrary = () => {
    const library = read('library.json')
    return [library, ...library.canvases.map(id => read('canvases', id, 'canvas.json'))]
  }
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  const entry = env.GRAPHIT_TEST_DIST ? resolve(env.GRAPHIT_TEST_DIST, 'main.cjs') : '.'
  const app = await _electron.launch({
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    args: [entry, '--user-data-dir=' + profile], env,
  })
  try {
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
    }, reports)
    const page = await app.firstWindow()
    const button = name => page.getByRole('button', { name, exact: true })
    const sidebar = page.getByRole('navigation', { name: 'Projects' })
    const showSidebar = async () => {
      if (!await sidebar.isVisible()) await button('Show sidebar').click()
    }
    await page.getByRole('tab', { selected: true }).waitFor()
    await showSidebar()
    await button('New Project').click()
    await button('Add canvas to Reports').click()
    const active = page.getByRole('tab', { name: 'Untitled canvas', selected: true })
    await active.waitFor()
    await showSidebar()
    const before = savedLibrary()
    const name = 'Quick Chat for Website'
    const entry = sidebar.getByRole('button', { name: 'Chat for Website', exact: true })
    const chat = page.getByRole('region', { name })
    const log = chat.getByRole('log')
    const input = chat.getByRole('textbox', { name: 'Message' })
    await button(name).click()
    await chat.waitFor()
    const lastCanvas = await sidebar.getByRole('button', { name: 'Untitled canvas' }).boundingBox()
    assert.ok((await entry.boundingBox()).y >= lastCanvas.y + lastCanvas.height)
    assert.ok(await active.isVisible())

    await input.fill('Hello')
    await button('Send message').click()
    await log.getByText('Hello', { exact: true }).waitFor()
    await log.getByText('Website heard Hello', { exact: true }).waitFor()
    await input.fill('Again')
    await entry.click()
    await chat.waitFor({ state: 'hidden' })
    await entry.click()
    await chat.waitFor()
    assert.ok(await chat.evaluate(panel => {
      const { x, y, width, height } = panel.getBoundingClientRect()
      const [hit, ...behind] = document.elementsFromPoint(x + width / 2, y + height / 2)
      return panel.contains(hit) && behind.some(element => element.role === 'application')
    }), 'The reopened chat should receive pointer events above the canvas')
    await log.getByText('Website heard Hello', { exact: true }).waitFor()
    assert.equal(await input.inputValue(), 'Again')

    await chat.getByRole('button', { name: 'Minimize chat', exact: true }).click()
    await chat.waitFor({ state: 'hidden' })
    assert.equal(await entry.getAttribute('aria-expanded'), 'false')
    await entry.click()
    await chat.waitFor()
    assert.equal(await entry.getAttribute('aria-expanded'), 'true')
    await log.getByText('Hello', { exact: true }).waitFor()
    await log.getByText('Website heard Hello', { exact: true }).waitFor()
    assert.equal(await input.inputValue(), 'Again')
    await input.press('Enter')
    await log.getByText('Website heard Hello then Again', { exact: true }).waitFor()
    await button('Close chat').click()
    await chat.waitFor({ state: 'hidden' })
    await entry.waitFor({ state: 'hidden' })
    await button(name).click()
    await input.waitFor()
    assert.doesNotMatch(await log.innerText(), /Hello|Again/)
    await input.fill('Fresh')
    await input.press('Enter')
    await log.getByText('Website heard Fresh', { exact: true }).waitFor()
    assert.deepEqual(savedLibrary(), before)

    await t.test('each project keeps one chat with its own draft, thread and pending reply', async () => {
      const reportsName = 'Quick Chat for Reports'
      const reportsEntry = sidebar.getByRole('button', { name: 'Chat for Reports', exact: true })
      const reportsChat = page.getByRole('region', { name: reportsName })
      const reportsInput = reportsChat.getByRole('textbox', { name: 'Message' })
      const reportsLog = reportsChat.getByRole('log')

      await input.fill('Wait until closed')
      await button(reportsName).evaluate(launcher => {
        launcher.click()
        launcher.click()
      })
      await reportsEntry.first().waitFor()
      assert.equal(await reportsEntry.count(), 1)
      assert.equal(await reportsInput.inputValue(), '')
      assert.doesNotMatch(await reportsLog.innerText(), /Fresh/)
      await reportsInput.fill('Summary')
      await reportsInput.press('Enter')
      await reportsLog.getByText('Reports heard Summary', { exact: true }).waitFor()
      await reportsInput.fill('Details')
      await button(reportsName).click()
      assert.equal(await reportsEntry.count(), 1)
      await button(name).click()
      assert.equal(await entry.count(), 1)
      assert.equal(await input.inputValue(), 'Wait until closed')
      assert.doesNotMatch(await log.innerText(), /Summary/)
      await input.press('Enter')
      const pending = chat.getByRole('status', { name: 'Waiting for reply' })
      await pending.waitFor()

      await reportsEntry.click()
      assert.equal(await reportsInput.inputValue(), 'Details')
      await reportsInput.press('Enter')
      await reportsLog.getByText('Reports heard Summary then Details', { exact: true }).waitFor()
      await entry.click()
      assert.ok(await pending.isVisible())
      await button('Close chat').click()
      await entry.waitFor({ state: 'hidden' })
      assert.ok(await reportsEntry.isVisible())
      await button(reportsName).click()
      await reportsInput.fill('Totals')
      await reportsInput.press('Enter')
      await reportsLog.getByText('Reports heard Summary then Details then Totals', { exact: true }).waitFor()
      assert.deepEqual(savedLibrary(), before)
    })

    await t.test('streams updates and a partial answer, then shows one formatted reply', async () => {
      const reportsName = 'Quick Chat for Reports'
      const reportsChat = page.getByRole('region', { name: reportsName })
      const reportsInput = reportsChat.getByRole('textbox', { name: 'Message' })
      await button(reportsName).click()
      await reportsInput.fill('Wait until closed')
      await reportsInput.press('Enter')
      await reportsChat.getByRole('status', { name: 'Waiting for reply' }).waitFor()
      await button(name).click()
      await input.fill('Check the branch')
      await input.press('Enter')
      await log.getByText('Checking local changes.', { exact: true }).waitFor()
      await log.getByText('Temporary update', { exact: true }).waitFor()

      writeFileSync(join(website, 'run'), '')
      await log.getByText('Run git status', { exact: true }).waitFor()
      await log.getByLabel('Running').waitFor()
      assert.match(await log.innerText(), /Checking local changes\./)
      assert.doesNotMatch(await log.innerText(), /Temporary update|Hidden details/)
      assert.doesNotMatch(await log.innerText(), /private output|--short/)
      writeFileSync(join(website, 'answer'), '')
      await log.getByText('Branch overview').waitFor()
      await log.getByLabel('Completed').waitFor()
      assert.equal(await log.getByLabel('Running').count(), 0)
      assert.doesNotMatch(await log.innerText(), /private output|--short|unrelated/)
      const pending = chat.getByRole('status', { name: 'Waiting for reply' })
      assert.ok(await pending.isVisible())

      await button(reportsName).click()
      assert.doesNotMatch(await reportsChat.getByRole('log').innerText(), /Checking local changes|git status|Branch overview/)
      await button('Close chat').click()
      await entry.click()
      await log.getByText('Branch overview').waitFor()
      writeFileSync(join(website, 'finish'), '')
      await pending.waitFor({ state: 'hidden' })
      await log.getByRole('heading', { name: 'Branch overview' }).waitFor()
      assert.equal((await log.innerText()).match(/Branch overview/g)?.length, 1)
      const line = log.getByRole('listitem')
      assert.equal(await line.getByRole('strong').innerText(), 'Clean')
      assert.equal(await line.getByRole('code').innerText(), 'main')
      assert.equal((await log.locator('pre code').innerText()).trim(), 'git status')
      assert.equal(await log.getByRole('button', { name: 'Injected' }).count(), 0)
      assert.equal(await log.getByRole('link', { name: 'Unsafe' }).count(), 0)
      assert.deepEqual(savedLibrary(), before)
    })
  } finally {
    await app.close()
  }
})
