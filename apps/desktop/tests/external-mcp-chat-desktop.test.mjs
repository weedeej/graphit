// Run node tests/external-mcp-chat-desktop.test.mjs against dist or GRAPHIT_TEST_DIST.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { _electron } from 'playwright-core'

// A temporary Codex thread in the test project. Replies identify the model and
// turn on that thread so a desktop follow-up can verify both were preserved.
async function appServer() {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid)
  let turn = 0
  for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'thread/start') {
      if (!params.ephemeral || params.cwd !== process.cwd()) throw new Error('Expected a temporary project chat')
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      const turnId = String(++turn)
      const message = params.input[0].text.split('\n')[0]
      const event = (method, data) => send({ method, params: { threadId, turnId, ...data } })
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      if (message.startsWith('Fail')) {
        event('turn/completed', { turn: { id: turnId, status: 'failed', error: { message: message + ' rejected' } } })
        continue
      }
      const item = { id: turnId, type: 'agentMessage', phase: 'final_answer', text: '' }
      if (message === 'Keep working') {
        event('item/started', { item })
        event('item/agentMessage/delta', { itemId: item.id, delta: 'Partial reply' })
        continue
      }
      if (message === 'Finish after disconnect') {
        await new Promise(resolve => {
          const watcher = require('node:fs').watch('.', { persistent: false }, (_, file) => {
            if (file !== 'finish') return
            watcher.close()
            resolve()
          })
          event('item/completed', { item: { ...item, id: 'note', phase: 'commentary', text: 'Work in progress' } })
        })
      }
      event('item/completed', { item: { ...item, text: (params.model ?? 'default') + ' reply ' + turnId } })
      event('turn/completed', { turn: { id: turnId, status: 'completed' } })
    } else send({ id, result: {} })
  }
}

async function desktop(t, check) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-chat-desktop-')))
  t.after(() => rmSync(profile, { recursive: true, force: true, maxRetries: 10 }))
  const workspace = join(profile, 'Website')
  mkdirSync(workspace)
  writeFileSync(join(profile, 'workspace.json'), JSON.stringify({ workspace }))
  writeFileSync(join(workspace, 'app-server'), '(' + appServer.toString() + ')()')
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  const entry = resolve(env.GRAPHIT_TEST_DIST || 'dist', 'main.cjs')
  const app = await _electron.launch({ env, args: [entry, '--user-data-dir=' + profile] })
  const child = app.process()
  const client = new Client({ name: 'quick-chat-desktop', version: 'test' })
  try {
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    const page = await app.firstWindow()
    await page.getByRole('tab', { selected: true }).waitFor()
    const win = await app.browserWindow(page)
    await win.evaluate(window => window.setContentSize(900, 760))
    const button = name => page.getByRole('button', { name, exact: true })
    await button('Show sidebar').waitFor()
    const { projectId, id, graph } = (await page.evaluate(() => window.graphit.load())).canvases[0]
    const { urls } = await page.evaluate(() => window.graphit.mcpServerStatus())
    const { token } = await page.evaluate(id => window.graphit.createMcpKey([id]), projectId)
    const url = urls.find(value => new URL(value).hostname === '127.0.0.1')
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }))
    const { tools } = await client.listTools()
    async function call(name, args = {}) {
      assert.ok(tools.some(tool => tool.name === name), name)
      const result = await client.callTool({ name, arguments: args })
      assert.ok(!result.isError, JSON.stringify(result.content))
      return result.structuredContent
    }

    await check({ app, child, page, win, button, workspace, projectId, id, graph, call })
  } finally {
    await client.close()
    if (child.exitCode === null) await app.close()
  }
}

test('HTTP MCP and the desktop share one temporary Quick Chat, including replies, drafts and close', t =>
  desktop(t, async ({ page, button, projectId, id, graph, call }) => {
    const name = 'Quick Chat for Website'
    const chat = page.getByRole('region', { name })
    const log = chat.getByRole('log')
    const input = chat.getByRole('textbox', { name: 'Message' })
    const { chatId } = await call('graphit_open_chat', { projectId })
    const target = { projectId, chatId }
    const modelSettings = { model: 'reader' }
    const references = [{ id, nodeId: graph.nodes[0].id }]
    const message = 'Review @notes'
    const sent = await call('graphit_send_chat', {
      ...target, message, modelSettings, mentions: [{ id, start: message.indexOf('@'), end: message.length }],
      context: { references, detachedMentions: [{ id }] },
    })
    await log.getByText('reader reply 1', { exact: true }).waitFor()
    await button('Send message').waitFor()
    assert.equal(await log.getByText(message, { exact: true }).count(), 1)
    await input.fill('From desktop')
    await input.press('Enter')
    await log.getByText('reader reply 2', { exact: true }).waitFor()
    await button('Send message').waitFor()
    const followed = await call('graphit_follow_chat', { ...target, afterRevision: sent.revision })
    assert.deepEqual(followed.turns.map(turn => turn.text), [message, 'From desktop'])
    assert.deepEqual(followed.modelSettings, modelSettings)
    assert.deepEqual(followed.submitted, { draft: { text: 'From desktop', mentions: [] }, context: { references } })

    await input.fill('Local draft')
    await button('Minimize chat').click()
    assert.equal((await call('graphit_open_chat', { projectId })).chatId, chatId)
    await input.waitFor()
    assert.ok(await input.evaluate(field => document.activeElement === field))
    await call('graphit_send_chat', { ...target, message: 'Fail first' })
    await log.getByText('Fail first rejected', { exact: true }).waitFor()
    assert.equal(await input.inputValue(), 'Local draft')
    await input.fill('')
    await call('graphit_send_chat', { ...target, message: '  Fail again  ' })
    await log.getByText('Fail again rejected', { exact: true }).waitFor()
    assert.equal(await input.inputValue(), '  Fail again  ')

    await call('graphit_send_chat', { ...target, message: 'Keep working' })
    await log.getByText('Partial reply', { exact: true }).waitFor()
    await button('Steer agent').waitFor()
    const active = (await call('graphit_get_chat', target)).turns.at(-1)
    assert.equal(active.status, 'waiting')
    assert.equal(active.reply, 'Partial reply')
    await call('graphit_close_chat', target)
    await chat.waitFor({ state: 'hidden' })

    await button(name).click()
    await input.waitFor()
    const [fresh] = (await call('graphit_list_targets')).chats
    assert.notEqual(fresh.chatId, chatId)
    assert.equal(await log.innerText(), '')
    assert.equal(await input.inputValue(), '')
    await call('graphit_send_chat', { ...fresh, message: 'New start' })
    await log.getByText('default reply 1', { exact: true }).waitFor()
    await button('Close chat').click()
    await chat.waitFor({ state: 'hidden' })
    assert.deepEqual((await call('graphit_list_targets')).chats, [])
  }))

test('HTTP MCP receives the last detached chat close acknowledgement before the idle desktop exits', t =>
  desktop(t, async ({ app, child, page, win, workspace, projectId, call }) => {
    const { chatId } = await call('graphit_open_chat', { projectId })
    const target = { projectId, chatId }
    await call('graphit_send_chat', { ...target, message: 'Finish after disconnect' })
    await page.getByRole('log').getByText('Work in progress', { exact: true }).waitFor()
    await Promise.all([page.waitForEvent('close'), win.evaluate(window => window.close())])
    await t.waitFor(async () => assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 0))

    let chat = await call('graphit_get_chat', target)
    assert.equal(chat.turns.at(-1).status, 'waiting')
    writeFileSync(join(workspace, 'finish'), '')
    while (chat.turns.at(-1).status === 'waiting') {
      chat = await call('graphit_follow_chat', { ...target, afterRevision: chat.revision })
    }
    assert.equal(chat.turns.at(-1).status, 'completed')
    assert.equal(chat.turns.at(-1).reply, 'default reply 1')
    assert.equal((await call('graphit_close_chat', target)).closed, true)
    await t.waitFor(() => assert.equal(child.exitCode, 0))
  }))
