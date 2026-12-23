// After npm run build, run node tests/steering.test.mjs from the project root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

// Each turn stays open until steered. Its reply echoes the original task and accepted guidance.
function appServer() {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid)
  let turnId, node, messages, delayedError, turns = 0
  function message(id, text, phase = 'commentary') {
    const item = { id, type: 'agentMessage', phase, text }
    send({ method: 'item/completed', params: { threadId, turnId, item } })
  }
  function finish(output) {
    message('reply', node ? JSON.stringify({ status: 'completed', output, additions: [] }) : output, 'final_answer')
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  }
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') {
      return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    }
    if (method === 'turn/start') {
      turnId = threadId + '-' + ++turns
      node = !!params.outputSchema
      const text = params.input[0].text
      messages = [node ? JSON.parse(text).currentNode.instruction : text]
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      if (delayedError) {
        send(delayedError)
        delayedError = undefined
        return message('start', 'Continuing with ' + messages[0])
      }
      return message('start', 'Working on ' + messages[0])
    }
    if (method !== 'turn/steer') return send({ id, result: {} })
    if (params.threadId !== threadId || params.expectedTurnId !== turnId) {
      return send({ id, error: { code: -32602, message: 'Wrong turn' } })
    }
    const text = params.input[0].text
    if (text === 'Try this') return send({ id, error: { code: -32602, message: 'Guidance rejected' } })
    if (text === 'Review navigation') return message('pending', 'Waiting for confirmation')
    if (text === 'Add a subtitle') {
      delayedError = { id, error: { code: -32602, message: 'Late rejection' } }
      return finish('Headline ready')
    }
    messages.push(text)
    send({ id, result: { turnId } })
    if (text === 'Check mobile') return message('mobile', 'Checking mobile layout')
    finish(messages.join(' then '))
  })
}

test('Quick Chat and the node inspector steer their own running turns', async t => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-steering-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const folder = join(profile, 'Website')
  mkdirSync(folder)
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  const id = 'draft'
  const path = join(profile, 'canvases', id)
  mkdirSync(path, { recursive: true })
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [{ id: 'site', folder }], canvases: [id], tabs: [id], activeId: id,
  }))
  const node = { id: 'review', title: 'Review', instruction: 'Review pages', x: 0, y: 0 }
  writeFileSync(join(path, 'canvas.json'), JSON.stringify({
    id, projectId: 'site', graph: { title: 'Draft', nodes: [node], edges: [] }, progress: [], activity: [],
  }))
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  const app = await _electron.launch({
    cwd: fileURLToPath(new URL('..', import.meta.url)), args: ['.', '--user-data-dir=' + profile], env,
  })
  try {
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    const page = await app.firstWindow()
    const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
    const inspector = page.getByRole('complementary', { name: 'Node' })
    const nodeInput = inspector.getByRole('textbox', { name: 'Message' })
    async function checkSteers(log, messages) {
      assert.equal(await log.getByText('You steered', { exact: true }).count(), messages.length)
      for (const text of messages) assert.equal(await log.getByText(text, { exact: true }).count(), 1, text)
      assert.doesNotMatch(await log.innerText(), /Message from|Review navigation|Try this|Outdated guidance|Add a subtitle/)
    }
    await button('Run').click()
    await page.getByRole('log').getByText('Working on Review pages').waitFor()
    await button('Show Review').click()

    // Stop while the server is still holding the steering request.
    await nodeInput.fill('Review navigation')
    await button('Steer agent', inspector).click()
    await inspector.getByText('Waiting for confirmation').waitFor()
    await button('Stop').click()
    await inspector.getByRole('heading', { name: 'Stopped' }).waitFor()
    const failure = inspector.getByRole('alert').filter({ hasText: 'Review navigation' })
    assert.match(await failure.innerText(), /turn ended/i)
    assert.equal(await button('Steer agent', inspector).isVisible(), false)
    await button('Resume').click()
    await button('Show Review').click()
    assert.equal(await nodeInput.inputValue(), '')
    assert.doesNotMatch(await inspector.innerText(), /Review navigation|turn ended/i)

    const name = 'Quick Chat for Website'
    if (!await button(name).isVisible()) await button('Show sidebar').click()
    await button(name).click()
    const chat = page.getByRole('region', { name })
    const log = chat.getByRole('log')
    const input = chat.getByRole('textbox', { name: 'Message' })
    await page.evaluate(() => {
      const off = window.graphit.onSteerReady(({ chatId }, id) => {
        if (!chatId) return
        window.firstChatSteerId = id
        off()
      })
    })
    await input.fill('Write a summary')
    await button('Send message', chat).click()
    await log.getByText('Working on Write a summary').waitFor()
    await input.fill('Try this')
    await button('Steer agent', chat).click()
    await page.getByRole('alert').filter({ hasText: 'Guidance rejected' }).waitFor()
    assert.equal(await input.inputValue(), 'Try this')
    await input.fill('Keep it brief')
    await input.press('Enter')
    await log.getByText('Write a summary then Keep it brief', { exact: true }).waitFor()
    await log.getByText('Keep it brief', { exact: true }).waitFor()
    await button('Send message', chat).waitFor()
    assert.doesNotMatch(await log.innerText(), /Try this|Review pages/)

    // A late submission for the previous turn must not reach the next reply in the same chat.
    await input.fill('Write a headline')
    await input.press('Enter')
    await log.getByText('Working on Write a headline').waitFor()
    const previous = await page.evaluate(() => window.firstChatSteerId)
    assert.ok(previous)
    await assert.rejects(page.evaluate(id => window.graphit.steer(id, 'Outdated guidance'), previous), /no longer running/i)
    await button('Minimize chat').click()

    await nodeInput.fill('Check mobile')
    await button('Steer agent', inspector).click()
    await inspector.getByText('Checking mobile layout').waitFor()
    await inspector.getByText('Check mobile', { exact: true }).waitFor()
    await checkSteers(inspector.getByRole('log'), ['Check mobile'])
    await nodeInput.fill('Include links')
    await nodeInput.press('Enter')
    await inspector.getByText('Review pages then Check mobile then Include links', { exact: true }).waitFor()
    await nodeInput.waitFor({ state: 'hidden' })
    assert.doesNotMatch(await inspector.innerText(), /Keep it brief|Write a headline/)
    const accepted = ['Check mobile', 'Include links']
    await checkSteers(inspector.getByRole('log'), accepted)
    await button('Activity').click()
    const activity = page.getByRole('complementary', { name: 'Activity' }).getByRole('log')
    await checkSteers(activity, accepted)
    assert.doesNotMatch(await activity.innerText(), /Keep it brief|Write a headline/)

    await button('Chat for Website').click()
    // Finish before confirming delivery, then send the old error during the next turn.
    await input.fill('Add a subtitle')
    await button('Steer agent', chat).click()
    await log.getByText('Headline ready', { exact: true }).waitFor()
    await chat.getByRole('alert').filter({ hasText: /turn ended/i }).waitFor()
    assert.equal(await input.inputValue(), 'Add a subtitle')
    await input.fill('Write a caption')
    await button('Send message', chat).click()
    await log.getByText('Continuing with Write a caption').waitFor()
    await input.fill('Use plain language')
    await button('Steer agent', chat).click()
    await log.getByText('Write a caption then Use plain language', { exact: true }).waitFor()
    assert.doesNotMatch(await chat.innerText(), /Outdated guidance|Check mobile|Include links|Add a subtitle|Late rejection/)
    await checkSteers(log, ['Keep it brief', 'Use plain language'])
    await button('Close chat').click()
    await button(name).click()
    assert.doesNotMatch(await log.innerText(), /You steered|Keep it brief|Use plain language/)
    await checkSteers(activity, accepted)
  } finally {
    await app.close()
  }
})
