// Run node tests/chat-transport.test.mjs with GRAPHIT_TEST_DIST pointing to the desktop bundle.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

// Echo the actual worker input without invoking any tools.
async function appServer() {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = 'temporary'
  let turn = 0
  for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'thread/start') {
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      const turnId = String(++turn)
      const text = JSON.stringify(params.input.map(item => item.text))
      const item = { id: turnId, type: 'agentMessage', phase: 'final_answer', text }
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      send({ method: 'item/completed', params: { threadId, turnId, item } })
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    } else send({ id, result: {} })
  }
}

test('Quick Chat preserves user wording across reconnect without injecting desktop commands', async t => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-chat-transport-')))
  t.after(() => rmSync(profile, { recursive: true, force: true, maxRetries: 10 }))
  const workspace = join(profile, 'Project')
  mkdirSync(workspace)
  writeFileSync(join(profile, 'workspace.json'), JSON.stringify({ workspace }))
  writeFileSync(join(workspace, 'app-server'), '(' + appServer.toString() + ')()')
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  const entry = env.GRAPHIT_TEST_DIST ? resolve(env.GRAPHIT_TEST_DIST, 'main.cjs') : '.'
  const app = await _electron.launch({
    cwd: fileURLToPath(new URL('..', import.meta.url)), env, args: [entry, '--user-data-dir=' + profile],
  })
  try {
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    const page = await app.firstWindow()
    await page.getByRole('tab', { selected: true }).waitFor()
    const send = message => page.evaluate(async message => {
      const { graphit } = window
      const projectId = (await graphit.load()).projects[0].id
      const reply = await graphit.sendChat('chat', projectId, message)
      const { submitted } = (await graphit.connect()).live.chats[0]
      return { input: JSON.parse(reply), submitted }
    }, message)

    for (const message of ['Review the change.', 'Restart Graphit and continue.']) {
      const { input, submitted } = await send(message)
      assert.equal(submitted.draft.text, message)
      assert.equal(input[0], message)
      assert.equal(input.filter(text => text === message).length, 1)
      assert.doesNotMatch(input.join('\n'), /graphit_app_restart_ready|Graphit desktop app restart/i)
    }
    await page.evaluate(() => window.graphit.closeChat('chat'))
    assert.equal(await page.evaluate(async () => (await window.graphit.connect()).live.chats.length), 0)
  } finally {
    await app.close()
  }
})
