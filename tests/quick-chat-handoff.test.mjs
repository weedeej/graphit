// After npm run build, run node tests/quick-chat-handoff.test.mjs from the project root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

const tasks = [
  { focus: 'Review the landing page.', note: 'Checking page links.', output: 'The links work.' },
  { focus: 'Review the invoice template.', note: 'Checking invoice totals.', output: 'The totals match.' },
]
const summary = 'The landing page and invoice template are in separate folders.'
const followUp = 'What did you check?'

// Each Codex thread records its own turns and EOF in the isolated workspace.
async function appServer(tasks, summary, followUp) {
  const { appendFileSync, watch } = require('node:fs')
  const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  const send = packet => console.log(JSON.stringify(packet))
  const steps = tasks.map(task => task.focus)
  const message = steps.join(' ')
  const tool = 'graphit_handoff'
  let threadId, available
  const record = text => appendFileSync('thread-' + threadId, text + '\n')
  for await (const line of input) {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'thread/start') {
      if (!params.ephemeral || params.cwd !== process.cwd()) throw new Error('Expected an isolated project thread')
      // Count even a thread that never receives a turn. Model discovery has none.
      threadId = require('node:crypto').randomUUID()
      appendFileSync('thread-' + threadId, '')
      available = params.dynamicTools?.some(spec => spec.name === tool)
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      const turnId = 'turn'
      const text = params.input[0].text
      const event = (method, data) => send({ method, params: { threadId, turnId, ...data } })
      const say = (phase, text) => event('item/completed', { item: { id: phase, type: 'agentMessage', phase, text } })
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      event('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 12 } } })
      let output
      if (text === message && !params.outputSchema && available) {
        record('chat')
        send({ id: 'split', method: 'item/tool/call', params: {
          threadId, turnId, callId: 'split', tool, arguments: { independent: true, summary, steps },
        } })
        const { result } = JSON.parse((await input.next()).value)
        output = result.success ? 'The reviews can proceed separately.' : result.contentItems[0].text
      } else if (params.outputSchema) {
        const { currentNode, step } = JSON.parse(text)
        const task = tasks.find(task => task.focus === step?.focus)
        if (!task || currentNode.instruction !== message || step.summary !== summary) throw new Error('Unexpected task')
        record(task.focus)
        // Hold one step open so the test can observe the original thread ending during work.
        const resume = task === tasks[0] && new Promise(resolve => {
          const watcher = watch('.', (_, file) => {
            if (file !== 'finish') return
            watcher.close()
            resolve()
          })
        })
        say('commentary', task.note)
        if (resume) await resume
        output = JSON.stringify({ status: 'completed', output: task.output, additions: [] })
      } else {
        record('follow-up')
        const context = params.input.map(item => item.text).join('\n')
        output = context.includes(followUp) && tasks.every(task => context.includes(task.output))
          ? 'Page links and invoice totals.' : 'Missing handoff or conversation context.'
      }
      say('final_answer', output)
      event('turn/completed', { turn: { id: turnId, status: 'completed' } })
    } else send({ id, result: {} })
  }
  if (threadId) record('closed')
}

test('Quick Chat ends the handing-off thread and keeps the independent reviews in the temporary chat', async t => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-chat-handoff-')))
  t.after(() => rmSync(profile, { recursive: true, force: true, maxRetries: 10 }))
  const workspace = join(profile, 'Website')
  mkdirSync(workspace)
  writeFileSync(join(profile, 'workspace.json'), JSON.stringify({ workspace }))
  const config = JSON.stringify([tasks, summary, followUp])
  writeFileSync(join(workspace, 'app-server'), '(' + appServer.toString() + ')(...' + config + ')')
  const threads = () => readdirSync(workspace).filter(name => name.startsWith('thread-'))
    .map(name => readFileSync(join(workspace, name), 'utf8').trim().split('\n'))
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  const app = await _electron.launch({
    cwd: fileURLToPath(new URL('..', import.meta.url)), env, args: ['.', '--user-data-dir=' + profile],
  })
  try {
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    const page = await app.firstWindow()
    await page.getByRole('tab', { selected: true }).waitFor()
    const read = (...path) => JSON.parse(readFileSync(join(profile, ...path), 'utf8'))
    const saved = () => {
      const library = read('library.json')
      return [library, ...library.canvases.map(id => read('canvases', id, 'canvas.json'))]
    }
    const before = saved()
    await page.evaluate(() => {
      window.attempts = {}
      window.graphit.onChatProgress(event => {
        if (event.kind === 'usage') window.attempts[event.attempt.attemptId] = event.attempt
      })
    })
    const button = name => page.getByRole('button', { name, exact: true })
    const name = 'Quick Chat for Website'
    if (!await button(name).isVisible()) await button('Show sidebar').click()
    await button(name).click()
    const chat = page.getByRole('region', { name })
    const input = chat.getByRole('textbox', { name: 'Message' })
    const log = chat.getByRole('log')
    await input.fill(tasks.map(task => task.focus).join(' '))
    await input.press('Enter')
    await log.getByText(tasks[0].note, { exact: true }).waitFor()
    await t.waitFor(() => assert.deepEqual(threads().find(([task]) => task === 'chat'), ['chat', 'closed']))
    assert.ok(await chat.getByRole('status', { name: 'Waiting for reply' }).isVisible())
    writeFileSync(join(workspace, 'finish'), '')
    await chat.getByRole('button', { name: 'Send message' }).waitFor()

    const answer = await log.locator('.output.agent').innerText()
    for (const task of tasks) {
      assert.ok(answer.includes(task.output), answer)
      const step = log.locator('.tool-entry').filter({ hasText: task.focus })
      assert.ok(await step.getByLabel('Completed').isVisible(), task.focus)
      assert.ok(await log.getByText(task.note, { exact: true }).isVisible())
    }
    const expected = ['chat', ...tasks.map(task => task.focus)].map(task => [task, 'closed'])
    await t.waitFor(() => assert.deepEqual(threads().sort(), expected.sort()))
    const attempts = await page.evaluate(() => Object.values(window.attempts))
    assert.equal(attempts.length, tasks.length + 1)
    assert.ok(attempts.every(attempt => attempt.status === 'completed' && attempt.inputTokens === 12))
    assert.equal(new Set(attempts.map(attempt => attempt.nodeId)).size, 1)
    assert.deepEqual(attempts.map(attempt => attempt.stepIndex).sort(), [0, 1, undefined])
    await input.fill(followUp)
    await input.press('Enter')
    await log.getByText('Page links and invoice totals.', { exact: true }).waitFor()
    await button('Close chat').click()
    await chat.waitFor({ state: 'hidden' })
    assert.deepEqual(saved(), before)
  } finally {
    await app.close()
  }
})
