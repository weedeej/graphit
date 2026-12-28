// Run node tests/chat-transport.test.mjs with GRAPHIT_TEST_DIST pointing to the desktop bundle.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
    if (method === 'config/read') {
      send({ id, result: { config: {} } })
    } else if (method === 'model/list') {
      const data = ['canvas', 'chat', 'custom'].map(model => ({
        model, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
        serviceTiers: [{ id: 'priority', name: 'Fast' }], availableAccessPrograms: { cyber: ['standard', 'daybreakBlue'] },
      }))
      send({ id, result: { data, nextCursor: null } })
    } else if (method === 'thread/start') {
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      const { model, effort, serviceTierForTurn, cyberAccessProgram } = params
      const settings = { model, effort, serviceTierForTurn, cyberAccessProgram }
      require('node:fs').writeFileSync('last-turn.json', JSON.stringify(settings))
      const turnId = String(++turn)
      const text = JSON.stringify(params.input.map(item => item.text))
      const item = { id: turnId, type: 'agentMessage', phase: 'final_answer', text }
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      send({ method: 'item/completed', params: { threadId, turnId, item } })
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    } else send({ id, result: {} })
  }
}

async function desktop(t, check) {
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
    await check(page, workspace)
  } finally {
    await app.close()
  }
}

test('Quick Chat preserves user wording across reconnect without injecting desktop commands', t =>
  desktop(t, async page => {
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
  }))

test('Quick Chat sends its default, override and Reset to the worker without changing the saved canvas', t =>
  desktop(t, async (page, workspace) => {
    const button = name => page.getByRole('button', { name, exact: true })
    const defaults = { model: 'chat', effort: 'high', serviceTierForTurn: 'priority', cyberAccessProgram: 'daybreakBlue' }
    const override = { model: 'custom', effort: 'low', serviceTierForTurn: 'default', cyberAccessProgram: 'standard' }
    async function select(panel, settings) {
      const field = name => panel.getByRole('combobox', { name, exact: true })
      await field('Model').selectOption(settings.model)
      await field('Reasoning').selectOption(settings.effort)
      await field('Speed mode').selectOption(settings.serviceTierForTurn)
      await field('Cyber access').selectOption(settings.cyberAccessProgram)
    }
    async function send(message, expected) {
      const input = page.getByRole('textbox', { name: 'Message' })
      await input.fill(message)
      await input.press('Enter')
      const results = page.getByRole('group', { name: 'Result', exact: true })
      await results.filter({ hasText: JSON.stringify(message) }).waitFor()
      assert.deepEqual(JSON.parse(readFileSync(join(workspace, 'last-turn.json'), 'utf8')), expected)
      const { projects, canvases, lastCanvasProjectId } = await page.evaluate(() => window.graphit.load())
      assert.deepEqual(canvases[0].graph.modelSettings, { model: 'canvas' })
      assert.deepEqual(projects[0].modelPreferences.lastCanvas, { model: 'canvas' })
      assert.equal(lastCanvasProjectId, projects[0].id)
    }

    await button('Canvas model settings').click()
    await page.getByRole('combobox', { name: 'Model', exact: true }).selectOption('canvas')
    await page.keyboard.press('Escape')
    await button('Settings').click()
    await button('Default Models').click()
    await select(page.getByRole('group', { name: 'Quick Chat' }), defaults)
    await button('Close settings').click()
    if (!await button('Quick Chat for Project').isVisible()) await button('Show sidebar').click()
    await button('Quick Chat for Project').click()
    await send('Initial', defaults)
    await button('Model settings').click()
    await select(page.getByRole('dialog', { name: 'Model settings' }), override)
    await page.keyboard.press('Escape')
    await send('Override', override)
    await page.reload()
    await button('Chat for Project').click()
    await send('Reconnected', override)
    await button('Model settings').click()
    await button('Reset').click()
    await page.keyboard.press('Escape')
    await send('Restored', defaults)
    await button('Close chat').click()
  }))
