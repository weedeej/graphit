// After npm run build, run node tests/background-chat.test.mjs from the project root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

async function appServer() {
  const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  const send = packet => console.log(JSON.stringify(packet))
  const record = value => require('node:fs').appendFileSync('events', value + '\n')
  let threadId, turnId
  const event = (method, data, id) => send({ method, id, params: { threadId, turnId, ...data } })
  async function waitForFile(name) {
    for await (const { filename } of require('node:fs/promises').watch('.', { persistent: false })) {
      if (filename === name) return
    }
  }
  for await (const line of input) {
    const { method, id, params, result } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'thread/start') {
      threadId = String(process.pid)
      record(params.ephemeral ? 'temporary' : 'persistent')
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      record(params.input[0].text)
      turnId = params.input[0].text === 'What should I review?' ? 'suggestion' : 'review'
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      if (turnId === 'suggestion') {
        event('item/completed', { item: { type: 'agentMessage', id: 'tip', phase: 'final_answer', text: 'Check **page margins**.' } })
        event('turn/completed', { turn: { id: turnId, status: 'completed' } })
        continue
      }
      const detached = waitForFile('ask')
      event('item/tool/requestUserInput', { questions: [{ id: 'page', question: 'Which page?' }] }, 'question')
      await detached
      event('item/permissions/requestApproval', { permissions: { network: { enabled: true } } }, 'network')
      record('asked')
    } else if (id === 'question') {
      record(result.answers.page.answers[0])
    } else if (id === 'network') {
      record(JSON.stringify(result.permissions))
      const detached = waitForFile('finish')
      event('item/completed', { item: { type: 'agentMessage', id: 'note', phase: 'commentary', text: 'Reviewing offline.' } })
      await detached
      event('item/completed', { item: { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'Review finished.' } })
      event('turn/completed', { turn: { id: turnId, status: 'completed' } })
      record('finished')
    } else send({ id, result: {} })
  }
  // Model discovery also opens an app server, without starting a thread.
  if (threadId) record('closed')
}

test('Quick Chat waits for decisions across window closes and retains the detached reply until Close chat', async t => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-background-chat-')))
  t.after(() => rmSync(profile, { recursive: true, force: true, maxRetries: 10 }))
  const workspace = join(profile, 'Website')
  mkdirSync(workspace)
  writeFileSync(join(profile, 'workspace.json'), JSON.stringify({ workspace }))
  writeFileSync(join(workspace, 'app-server'), '(' + appServer.toString() + ')()')
  const events = () => readFileSync(join(workspace, 'events'), 'utf8').trim().split('\n')
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  const app = await _electron.launch({
    cwd: fileURLToPath(new URL('..', import.meta.url)), env, args: ['.', '--user-data-dir=' + profile],
  })
  try {
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    let page = await app.firstWindow()
    const button = name => page.getByRole('button', { name, exact: true })
    const name = 'Quick Chat for Website'
    const chat = () => page.getByRole('region', { name })
    async function openChat() {
      await page.getByRole('tab', { selected: true }).waitFor()
      if (!await button(name).isVisible()) await button('Show sidebar').click()
      await button(name).click()
      await chat().waitFor()
    }
    async function reconnect(signal, expected) {
      const win = await app.browserWindow(page)
      await Promise.all([page.waitForEvent('close'), win.evaluate(window => window.close())])
      writeFileSync(join(workspace, signal), '')
      await t.waitFor(() => assert.deepEqual(events(), expected))
      assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 0)
      const opened = app.waitForEvent('window')
      await app.evaluate(({ app }) => app.emit('activate'))
      page = await opened
      await openChat()
    }

    await openChat()
    const message = chat().getByRole('textbox', { name: 'Message' })
    await message.fill('What should I review?')
    await message.press('Enter')
    const suggestion = () => chat().getByRole('group', { name: 'Result', exact: true }).filter({ hasText: 'page margins' })
    const note = 'Use the print stylesheet.'
    await suggestion().getByRole('strong').selectText()
    await button('Annotate passage').click()
    await suggestion().getByRole('textbox', { name: 'Annotation' }).fill(note)
    await button('Save annotation').click()
    await suggestion().getByText(note, { exact: true }).waitFor()

    await message.fill('Review a page')
    await message.press('Enter')
    await chat().getByRole('heading', { name: 'Which page?' }).waitFor()
    const waiting = ['temporary', 'What should I review?', 'Review a page', 'asked']
    await reconnect('ask', waiting)
    const approval = chat().getByRole('form', { name: 'Allow additional permissions?' })
    await approval.waitFor()
    await suggestion().getByText(note, { exact: true }).waitFor()
    assert.deepEqual(events(), waiting)
    await chat().getByRole('heading', { name: 'Which page?' }).waitFor()
    await chat().getByRole('textbox', { name: 'Custom answer' }).fill('Contact')
    await button('Send answer').click()
    await approval.getByRole('button', { name: 'Decline' }).click()
    await chat().getByRole('log').getByText('Reviewing offline.').waitFor()

    const done = [...waiting, 'Contact', '{}', 'finished']
    await reconnect('finish', done)
    const log = chat().getByRole('log')
    await suggestion().getByText(note, { exact: true }).waitFor()
    await log.getByText('Review a page', { exact: true }).waitFor()
    await log.getByText('Review finished.', { exact: true }).waitFor()
    await button('Send message').waitFor()
    await button('Close chat').click()
    await button('Chat for Website').waitFor({ state: 'hidden' })
    await t.waitFor(() => assert.deepEqual(events(), [...done, 'closed']))
    await openChat()
    assert.doesNotMatch(await chat().getByRole('log').innerText(), /Review a page|Review finished|page margins|print stylesheet/)
  } finally {
    await app.close()
  }
})
