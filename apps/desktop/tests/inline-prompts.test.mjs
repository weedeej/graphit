// After npm run build, run node tests/inline-prompts.test.mjs from the project root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

// Independent servers deliberately reuse the same request and field IDs.
async function appServer() {
  const { watch } = require('node:fs')
  const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid)
  let turns = 0
  for await (const line of input) {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'thread/start') {
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      const turnId = String(++turns)
      const event = (method, data, id) => send({ method, id, params: { threadId, turnId, ...data } })
      const say = (phase, text) => event('item/completed', { item: { id: phase, type: 'agentMessage', phase, text } })
      const task = params.outputSchema ? JSON.parse(params.input[0].text).currentNode.id : 'Chat'
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      let output
      if (task === 'Start') {
        // Let the developer switch to a different tab before either question arrives.
        await new Promise(resolve => {
          const watcher = watch('.', (_, file) => {
            if (file !== 'continue') return
            watcher.close()
            resolve()
          })
          say('commentary', 'Preparing review')
        })
        output = 'Ready'
      } else {
        const questions = [{ id: 'page', question: task + ' page?' }]
        if (params.outputSchema) questions.push({ id: 'code', question: 'Private code', isSecret: true })
        event('item/tool/requestUserInput', { questions }, 'question')
        const { answers } = JSON.parse((await input.next()).value).result
        if (!Object.keys(answers).length) output = 'Question canceled'
        else if (params.outputSchema) {
          output = answers.code.answers[0] === 'private-' + task ? task + ' checked ' + answers.page.answers[0] : 'Wrong code'
        } else {
          event('item/commandExecution/requestApproval', { command: 'git status', availableDecisions: ['accept', 'decline'] }, 'approval')
          const { decision } = JSON.parse((await input.next()).value).result
          output = 'Chat received ' + answers.page.answers[0] + ' and ' + decision
        }
      }
      say('final_answer', params.outputSchema ? JSON.stringify({ status: 'completed', output, additions: [] }) : output)
      event('turn/completed', { turn: { id: turnId, status: 'completed' } })
    } else send({ id, result: {} })
  }
}

test('sibling nodes and Quick Chat take independent answers, ignoring replies to a stopped attempt', async t => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-prompts-')))
  t.after(() => rmSync(profile, { recursive: true, force: true, maxRetries: 10 }))
  const folder = join(profile, 'Website')
  mkdirSync(folder)
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  const tabs = ['Review', 'Notes']
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [{ id: 'site', folder }], canvases: tabs, tabs, activeId: 'Review',
  }))
  const siblings = ['Links', 'Spelling']
  for (const id of tabs) {
    const path = join(profile, 'canvases', id)
    mkdirSync(path, { recursive: true })
    const nodes = ['Start', ...siblings].map((id, index) => ({
      id, title: id, instruction: id, x: index ? 400 : 0, y: index * 200,
    }))
    const edges = siblings.map(target => ({ source: 'Start', target }))
    writeFileSync(join(path, 'canvas.json'), JSON.stringify({
      id, projectId: 'site', graph: { title: id, nodes, edges }, progress: [], activity: [],
    }))
  }
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  const app = await _electron.launch({
    cwd: fileURLToPath(new URL('..', import.meta.url)), env, args: ['.', '--user-data-dir=' + profile],
  })
  try {
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    const page = await app.firstWindow()
    const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
    const tab = name => page.getByRole('tab', { name, exact: true })
    const inspector = page.getByRole('complementary', { name: 'Node' })
    const answered = scope => scope.getByRole('log').getByText('You answered', { exact: true })
    const prompt = scope => scope.getByRole('form', { name: 'Codex needs your input' })
    const form = prompt(inspector)
    const inline = nodeId => prompt(button(nodeId))
    const chatName = 'Quick Chat for Website'
    const chat = page.getByRole('region', { name: chatName })
    const message = chat.getByRole('textbox', { name: 'Message' })
    const question = prompt(chat)
    await tab('Review').waitFor()
    await page.evaluate(() => {
      window.graphit.onPrompt(requests => { window.pending = requests })
    })
    await button('Run').click()
    await page.getByRole('log').getByText('Preparing review').waitFor()
    await tab('Notes').click()
    writeFileSync(join(folder, 'continue'), '')
    await page.waitForFunction(() => window.pending?.length === 2)
    const [first, second] = await page.evaluate(() => window.pending)
    assert.deepEqual([first.nodeId, second.nodeId].sort(), siblings)
    assert.notEqual(first.attemptId, second.attemptId)
    assert.equal(await tab('Notes').getAttribute('aria-selected'), 'true')
    assert.equal(await page.getByRole('dialog').count(), 0)
    await button(first.nodeId).click()
    await inspector.getByLabel('Instructions').fill('An unrelated edit')
    assert.equal(await prompt(page).count(), 0)

    if (!await button(chatName).isVisible()) await button('Show sidebar').click()
    await button(chatName).click()
    await message.fill('Review a page')
    await message.press('Enter')
    await question.getByRole('heading', { name: 'Chat page?' }).waitFor()
    await question.getByRole('textbox', { name: 'Custom answer' }).fill('Contact')
    await button('Send answer', question).click()
    const approval = chat.getByRole('form', { name: 'Allow command?' })
    await approval.getByText('git status').waitFor()
    await answered(chat).waitFor()
    assert.doesNotMatch(await chat.getByRole('log').ariaSnapshot(), /You steered|Contact/)
    assert.equal(await button('Allow for session', approval).count(), 0)
    await button('Decline', approval).click()
    await chat.getByRole('log').getByText('Chat received Contact and decline').waitFor()
    await button('Send message', chat).waitFor()
    await message.fill('Ask again')
    await message.press('Enter')
    await button('Cancel', question).click()
    await chat.getByRole('log').getByText('Question canceled').waitFor()
    assert.equal(await answered(chat).count(), 1, 'Approval and cancellation are not answers')
    await button('Close chat').click()

    async function answer(nodeId, pageName, target) {
      await button('Show ' + nodeId).click()
      const other = target === form ? inline(nodeId) : form
      await target.getByLabel(nodeId + ' page?').fill(pageName)
      const code = target.getByLabel('Private code')
      assert.equal(await code.getAttribute('type'), 'password')
      await code.fill('private-' + nodeId)
      assert.equal(await other.getByLabel('Private code').inputValue(), '')
      await button('Send', target).click()
      await inspector.getByText(nodeId + ' checked ' + pageName, { exact: true }).waitFor()
      await answered(inspector).waitFor()
      assert.doesNotMatch(await inspector.getByRole('log').ariaSnapshot(), /You steered|private-|Obsolete|Home|About/)
      assert.equal(await form.count(), 0)
      assert.equal(await inline(nodeId).count(), 0)
    }
    await tab('Review').click()
    for (const nodeId of siblings) await inline(nodeId).getByLabel(nodeId + ' page?').waitFor()
    assert.equal(await inline('Start').count(), 0)
    await answer(second.nodeId, 'About', inline(second.nodeId))
    await button('Activity').click()
    await button('Show ' + first.nodeId).click()
    await form.getByLabel(first.nodeId + ' page?').fill('Obsolete')
    await inline(first.nodeId).getByLabel('Private code').fill('private-obsolete')
    await button('Stop', form).click()
    await inspector.getByRole('heading', { name: 'Stopped' }).waitFor()
    assert.equal(await prompt(page).count(), 0)
    await button('Resume').click()
    await page.waitForFunction(old => window.pending.some(request => request.attemptId !== old), first.attemptId)
    const [resumed] = await page.evaluate(() => window.pending)
    assert.equal(resumed.nodeId, first.nodeId)
    await page.evaluate(async ({ first, resumed }) => {
      const stale = { action: 'send', values: { page: 'Obsolete', code: 'stale' } }
      await window.graphit.answerPrompt(first.id, first.attemptId, stale)
      await window.graphit.answerPrompt(resumed.id, first.attemptId, stale)
    }, { first, resumed })
    await answer(first.nodeId, 'Home', form)
    await button('Run').waitFor()
    assert.deepEqual(await page.evaluate(() => window.pending), [])
    await button('Activity').click()
    const activity = page.getByRole('complementary', { name: 'Activity' })
    await activity.waitFor()
    assert.equal(await answered(activity).count(), siblings.length)
    const saved = readFileSync(join(profile, 'canvases', 'Review', 'canvas.json'), 'utf8')
    assert.doesNotMatch(saved, /private-|Obsolete/)
    // The fixture's final output echoes the page. The activity log must not.
    assert.doesNotMatch(JSON.stringify(JSON.parse(saved).activity), /Home|About/)
  } finally {
    await app.close()
  }
})
