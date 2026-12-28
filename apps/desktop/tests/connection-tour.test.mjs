// Run node tests/connection-tour.test.mjs against dist or GRAPHIT_TEST_DIST.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { _electron } from 'playwright-core'

const connectTitle = 'Connect Codex or a provider'
const startTitle = 'Add a Start Node'
const firstTitle = 'Set up the first node'
const addTitle = 'Add a second node'
const secondTitle = 'Set up the second node'
const runTitle = 'Run the canvas'
const firstName = 'Check website links'
const secondName = 'Write the report'
const history = [connectTitle, 'Choose a project folder', 'Add a canvas', startTitle, firstTitle, addTitle, secondTitle, runTitle]

async function desktop(t) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-connection-')))
  const env = { ...process.env, GRAPHIT_CODEX: join(profile, 'fixture-codex'), GRAPHIT_TEST_LOGIN: 'missing' }
  delete env.ELECTRON_RUN_AS_NODE
  const main = resolve(env.GRAPHIT_TEST_DIST || 'dist', 'main.cjs')
  const app = await _electron.launch({ env, args: [main, '--user-data-dir=' + profile] })
  t.after(async () => {
    await app.close()
    rmSync(profile, { recursive: true, force: true, maxRetries: 10 })
  })
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  // Keep the real CLI status parser and IPC. Only the disposable desktop's CLI probes are simulated.
  await app.evaluate(() => {
    const child = process.getBuiltinModule('node:child_process')
    const execFile = child.execFile
    child.execFile = (file, args, options, done) => {
      if (file !== process.env.GRAPHIT_CODEX) return execFile(file, args, options, done)
      const login = process.env.GRAPHIT_TEST_LOGIN
      if (login === 'missing') return done(new Error('Not installed'), '', '')
      if (args[0] === '--version') return done(null, 'codex-cli 0.177.3', '')
      if (login === 'in') return done(null, '', 'Logged in using an API key - test-private')
      done(new Error('Login failed'), '', login === 'out' ? 'Not logged in' : 'Could not read configuration')
    }
  })
  const cli = login => app.evaluate((_, login) => { process.env.GRAPHIT_TEST_LOGIN = login }, login)
  const page = await app.firstWindow()
  const button = name => page.getByRole('button', { name, exact: true })
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  const prompt = name => page.getByRole('group', { name, exact: true })
  const start = prompt(connectTitle)
  const folder = prompt('Choose a project folder')
  await start.waitFor()
  async function connected() {
    await folder.waitFor()
    await button('New Project').and(page.locator(':focus')).waitFor()
    assert.equal(await settings.isVisible(), false)
    assert.deepEqual(await page.evaluate(async () => (await window.graphit.load()).projects), [])
  }
  return { app, page, profile, cli, button, prompt, start, folder, settings, connected }
}

test('Next previews unfinished steps without connecting, creating a project or running a canvas', async t => {
  const { page, button, prompt } = await desktop(t)
  const titles = [...history.filter(title => title !== secondTitle), 'Open Quick Chat']
  for (const [index, title] of titles.entries()) {
    if (index) await button('Next').click()
    await prompt(title).waitFor()
    const count = index < titles.indexOf(runTitle) ? 9 : 8
    assert.ok(await prompt(title).getByText(`${index + 1} of ${count}`, { exact: true }).isVisible())
  }
  assert.equal(await button('Next').count(), 0)
  await button('Previous').click()
  await prompt(runTitle).waitFor()
  await button('Previous').click()
  await prompt(addTitle).waitFor()
  await button('Skip').click()
  await prompt(addTitle).waitFor({ state: 'detached' })
  const { projects, canvases, tabs } = await page.evaluate(() => window.graphit.load())
  assert.deepEqual({ projects, canvases, tabs }, { projects: [], canvases: [], tabs: [] })
})

test('the tour auto-advances only after a current Codex sign-in, including after closing Settings or signing out', async t => {
  const { page, cli, button, start, settings, connected } = await desktop(t)
  assert.ok(await button('Skip').isVisible())
  assert.equal(await button('Previous').count(), 0)
  assert.ok(await button('Next').isEnabled())
  await page.keyboard.press('ArrowRight')
  await start.waitFor()
  await button('Settings').click()
  await settings.getByText('npm install -g @openai/codex').waitFor()
  await button('Close settings').click()
  await start.waitFor()
  await cli('out')
  await button('Settings').click()
  await settings.getByText('codex login', { exact: true }).waitFor()
  await cli('unknown')
  await button('Check again').click()
  await settings.getByText('codex login status').waitFor()
  await cli('in')
  await button('Check again').click()
  await button('Use Codex').waitFor()
  assert.doesNotMatch(await settings.innerText(), /test-private/)
  await cli('out')
  await button('Use Codex').click()
  await settings.getByText('Signed out').waitFor()
  await button('Close settings').click()
  await start.waitFor()
  await cli('in')
  await button('Settings').click()
  await settings.getByText('Signed in').waitFor()
  await button('Use Codex').click()
  await connected()
})

test('the guided picker stays on New Project after cancellation or an unavailable folder, then shows the chosen project', async t => {
  const { app, page, profile, cli, button, folder, connected } = await desktop(t)
  const project = join(profile, 'Reports')
  await app.evaluate(({ dialog }, { profile, project }) => {
    const canceled = { canceled: true, filePaths: [profile] }
    const selected = { canceled: false, filePaths: [project] }
    const results = [canceled, selected, selected]
    dialog.showOpenDialog = async () => results.shift()
  }, { profile, project })
  const picker = button('New Project')
  const focused = picker.and(page.locator(':focus'))
  await cli('in')
  await button('Settings').click()
  await button('Use Codex').click()
  await connected()
  await focused.click()
  await connected()
  assert.equal(await page.getByRole('alert').count(), 0)

  await focused.click()
  await page.getByRole('alert').filter({ hasText: 'Project folder unavailable' }).waitFor()
  await connected()
  await button('Dismiss').click()
  await page.getByRole('alert').waitFor({ state: 'hidden' })
  await folder.waitFor()

  const win = await app.browserWindow(page)
  await win.evaluate(win => win.setSize(...win.getMinimumSize()))
  await button('Show sidebar').waitFor()
  mkdirSync(project)
  await picker.click()
  await folder.waitFor({ state: 'detached' })
  await button('Reports').waitFor()
  const add = button('Add canvas to Reports')
  await add.and(page.locator(':focus')).waitFor()
  const library = await page.evaluate(() => window.graphit.load())
  assert.deepEqual(library.projects.map(p => p.folder), [project])
  assert.deepEqual(library.canvases, [])
  assert.deepEqual(library.tabs, [])
  assert.equal(library.activeId, '')
  await add.click()
  await page.getByRole('tab', { name: 'Untitled canvas', selected: true }).waitFor()
  const { canvases } = await page.evaluate(() => window.graphit.load())
  assert.deepEqual(canvases.map(c => c.projectId), [library.projects[0].id])
})

test('a saved provider needs the CLI and a usable model list before the folder step', async t => {
  const { page, profile, cli, button, settings, connected } = await desktop(t)
  const secret = 'test-provider-key'
  let models = []
  const server = createServer((request, response) => {
    if (request.url !== '/v1/models') return response.writeHead(404).end()
    const token = request.headers.authorization
    if (token !== 'Bearer ' + secret) return response.writeHead(401).end(token)
    response.end(JSON.stringify({ data: [{ id: token }, ...models] }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  await button('Settings').click()
  await settings.getByText('Not installed').waitFor()
  await button('Add provider').click()
  await settings.getByLabel('Name', { exact: true }).fill('Local')
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  const url = settings.getByLabel('Base URL')
  await url.fill(baseUrl + '?invalid=true')
  const key = settings.getByLabel('API key', { exact: true })
  await key.fill('test-rejected')
  await button('Save').click()
  await settings.getByRole('alert').filter({ hasText: 'query parameters' }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.graphit.listProviders()), [])
  await url.fill(baseUrl)
  await button('Save').click()
  const use = button('Use Local')
  await use.waitFor()
  assert.ok(await use.isDisabled())
  await cli('in')
  await button('Check again').click()
  await button('Use Codex').waitFor()
  await use.click()
  await settings.getByRole('alert').filter({ hasText: 'HTTP 401' }).waitFor()
  assert.doesNotMatch(await settings.innerText(), /test-rejected/)
  await button('Edit Local').click()
  assert.equal(await key.inputValue(), '')
  await key.fill(secret)
  await button('Save').click()
  await cli('out')
  await use.click()
  await settings.getByRole('alert').filter({ hasText: 'no models' }).waitFor()
  assert.ok(!readFileSync(join(profile, 'providers.json'), 'utf8').includes(secret))
  assert.ok(!JSON.stringify(await page.evaluate(() => window.graphit.listProviders())).includes(secret))
  models = [{ id: 'local-model' }]
  await use.click()
  await connected()
})

// GRAPHIT_CODEX runs Node in the chosen folder. The fixture asks for a decision without executing a command.
async function appServer() {
  const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid)
  const turnId = 'review'
  const event = (method, data, id) => send({ method, id, params: { threadId, turnId, ...data } })
  for await (const line of input) {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'config/read') {
      send({ id, result: { config: {} } })
    } else if (method === 'model/list') {
      send({ id, result: { data: [] } })
    } else if (method === 'thread/start') {
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      const { currentNode } = JSON.parse(params.input[0].text)
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      if (currentNode.instruction === 'Summarize link checks') {
        const text = JSON.stringify({ status: 'completed', output: 'Links checked', additions: [] })
        event('item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text } })
        event('turn/completed', { turn: { id: turnId, status: 'completed' } })
        continue
      }
      event('item/tool/requestUserInput', { questions: [{ id: 'page', question: 'Which page?' }] }, 'question')
      const answer = await input.next()
      if (answer.done) return
      const { answers } = JSON.parse(answer.value).result
      event('item/commandExecution/requestApproval', {
        command: 'git status', availableDecisions: ['accept', 'decline'],
      }, 'approval')
      const { decision } = JSON.parse((await input.next()).value).result
      const output = [currentNode.instruction, answers.page.answers[0], decision].join(' / ')
      const text = JSON.stringify({ status: 'completed', output, additions: [] })
      event('item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text } })
      event('turn/completed', { turn: { id: turnId, status: 'completed' } })
    } else send({ id, result: {} })
  }
}

function reachable(element) {
  const { x, y, width, height } = element.getBoundingClientRect()
  return element.contains(document.elementFromPoint(x + width / 2, y + height / 2))
}

async function checkGuide(prompt, title, descriptionPattern, position) {
  await prompt.waitFor()
  assert.ok(await prompt.getByText(position, { exact: true }).isVisible(), `${title} shows ${position}`)
  const description = await prompt.evaluate(el => el.ariaDescribedByElements[0]?.innerText)
  assert.match(description, descriptionPattern)
  const heading = await prompt.getByText(title, { exact: true }).boundingBox()
  const detail = await prompt.getByText(description, { exact: true }).boundingBox()
  assert.ok(heading && detail && detail.y >= heading.y + heading.height, title + ' has a visible explanation below it')
  return description
}

async function guidedCanvas(t, { colorScheme, compact } = {}) {
  const { app, profile, page, button, cli, prompt } = await desktop(t)
  if (colorScheme) await page.emulateMedia({ colorScheme })
  if (compact) {
    const win = await app.browserWindow(page)
    await win.evaluate(win => win.setSize(...win.getMinimumSize()))
    await button('Show sidebar').waitFor()
  }
  async function highlight(title, target, descriptionPattern, position) {
    const guide = prompt(title)
    const description = await checkGuide(guide, title, descriptionPattern, position)
    assert.deepEqual(await target.evaluate(el => el.ariaDescribedByElements.map(item => item.innerText)), [title, description])
    assert.ok(await target.evaluate(reachable), title + ' target is reachable without scrolling')
    return guide
  }
  const project = join(profile, 'Website')
  mkdirSync(project)
  writeFileSync(join(project, 'app-server'), '(' + appServer.toString() + ')()')
  await app.evaluate(({ dialog }, { project, node }) => {
    process.env.GRAPHIT_CODEX = node
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [project] })
  }, { project, node: process.execPath })
  await cli('in')
  await highlight(connectTitle, button('Settings'), /Settings.*tasks/i, '1 of 9')
  await button('Settings').click()
  await button('Use Codex').click()
  const picker = button('New Project').and(page.locator(':focus'))
  await highlight('Choose a project folder', picker, /folder.*run/i, '2 of 9')
  await picker.click()
  await highlight('Add a canvas', button('Add canvas to Website'), /connect tasks/i, '3 of 9')
  await button('Add canvas to Website').click()
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const title = inspector.getByLabel('Title', { exact: true })
  const instructions = inspector.getByLabel('Instructions', { exact: true })
  const add = button('Add node')
  await highlight(startTitle, add, /first task/i, '4 of 9')
  assert.ok(await button('Run').isDisabled())
  assert.equal(await button('Start Node').count(), 0)
  async function addTask(guideTitle, position) {
    await add.click()
    const fields = inspector.getByRole('group', { name: 'Title and instructions' })
    await highlight(guideTitle, fields, /title.*instructions/i, position)
    await title.and(page.locator(':focus')).waitFor()
    for (const field of [title, instructions]) {
      assert.equal(await field.inputValue(), '')
      assert.ok(await field.evaluate(reachable), guideTitle + ' leaves the editor reachable')
    }
  }
  async function firstTask({ skipInstructions } = {}) {
    await addTask(firstTitle, '5 of 9')
    await button('Start Node').waitFor()
    await title.fill(firstName)
    await title.press('Tab')
    await instructions.and(page.locator(':focus')).waitFor()
    assert.ok(await prompt(firstTitle).isVisible())
    if (skipInstructions) await button('Next').click()
    else {
      await instructions.fill('Check links')
      await instructions.press('Tab')
    }
    await highlight(addTitle, add, /output.*Next/i, '6 of 9')
  }
  async function addSecond() {
    await addTask(secondTitle, '7 of 9')
    await page.getByLabel(/^Edge from /).waitFor()
  }
  return { app, page, button, prompt, highlight, inspector, title, instructions, add, firstTask, addSecond }
}

test('deleting the first node and undoing a dependent restore their Add steps, then Skip leaves normal Run validation', async t => {
  const { page, button, prompt, add, firstTask, addSecond, instructions } = await guidedCanvas(t)
  await add.click()
  await prompt(firstTitle).waitFor()
  await button('Delete node').click()
  await prompt(startTitle).waitFor()
  assert.ok(await button('Run').isDisabled())
  await firstTask()
  await addSecond()
  await button('Undo').click()
  await prompt(addTitle).waitFor()
  assert.equal(await button('Untitled node').count(), 0)
  await button('Skip').click()
  await prompt(addTitle).waitFor({ state: 'detached' })
  await button(firstName).click()
  await instructions.fill('')
  assert.ok(await button('Run').isEnabled())
  await button('Run').click()
  await page.getByRole('alert').filter({ hasText: 'Add instructions to this node before running.' }).waitFor()
  assert.equal(await button('Skip').count(), 0)
})

test('the compact tour leaves both nodes clickable and follows a disconnected then reconnected dependency', async t => {
  const { page, button, firstTask, addSecond, prompt } = await guidedCanvas(t, { compact: true })
  await firstTask()
  await addSecond()
  const start = button(firstName)
  const second = button('Untitled node')
  await start.click({ trial: true })
  await second.click({ trial: true })
  const edge = page.getByLabel(/^Edge from /)
  await edge.click()
  await button('Remove connection').click()
  await prompt(addTitle).waitFor()
  assert.equal(await edge.count(), 0)
  await start.getByTitle('Drag to connect').dragTo(second.getByTitle('Input'))
  await edge.waitFor()
  await prompt(secondTitle).waitFor()
  assert.ok(await button('Run').isEnabled())
})

async function guidedRun(t, options = {}) {
  const { app, page, button, highlight, inspector, title, instructions, firstTask, addSecond } = await guidedCanvas(t, options)
  await firstTask(options)
  if (options.solo) {
    await button('Next').click()
  } else {
    await addSecond()
    await title.fill(secondName)
    await instructions.fill('Summarize link checks')
    await instructions.press('Tab')
  }
  const guide = await highlight(runTitle, button('Run'), /Run.*output/i, options.solo ? '7 of 8' : '8 of 9')
  assert.ok(await button('Run').isEnabled())
  const saved = () => page.evaluate(async () => (await window.graphit.load()).canvases[0])
  assert.equal((await saved()).run, undefined)
  const question = inspector.getByRole('form', { name: 'Codex needs your input' })
  async function answer() {
    await question.getByRole('textbox', { name: 'Custom answer' }).fill('Home')
    await question.getByRole('button', { name: 'Send answer' }).click()
    const approval = inspector.getByRole('form', { name: 'Allow command?' })
    await approval.getByText('git status').waitFor()
    await approval.getByRole('button', { name: 'Decline' }).click()
  }
  async function completed() {
    await page.getByRole('group', { name: /^(Open Quick Chat|Show sidebar)$/ }).waitFor()
    await button('Run').waitFor()
    await guide.waitFor({ state: 'detached' })
    await inspector.getByRole('heading', { name: 'Output' }).waitFor()
    const output = inspector.getByText('Check links / Home / decline', { exact: true })
    await output.waitFor()
    assert.ok(await output.evaluate(reachable), 'The completed output is visible without scrolling')
    const { run } = await saved()
    assert.equal(run.status, 'completed')
    return run
  }
  return { app, page, button, guide, instructions, inspector, question, saved, answer, completed, highlight }
}

async function guidedChat(t, options = {}) {
  const { app, page, button, question, answer, completed, highlight } = await guidedRun(t, options)
  await button('Run').click()
  await question.waitFor()
  assert.equal(await page.getByRole('group', { name: /^(Open Quick Chat|Show sidebar)$/ }).count(), 0)
  await answer()
  const run = await completed()
  assert.deepEqual(run.nodes.map(node => node.status), options.solo ? ['completed'] : ['completed', 'completed'])
  const tasks = [{ title: firstName, instruction: 'Check links' }]
  if (!options.solo) tasks.push({ title: secondName, instruction: 'Summarize link checks' })
  const { startId, nodes, edges } = run.graph
  assert.deepEqual(nodes.map(({ title, instruction }) => ({ title, instruction })), tasks)
  assert.equal(startId, nodes[0].id)
  assert.deepEqual(edges, options.solo ? [] : [{ source: startId, target: nodes[1].id }])
  const position = options.solo ? '8 of 8' : '9 of 9'
  if (options.compact) {
    await highlight('Show sidebar', button('Show sidebar'), /Quick Chat/, position)
    await button('Show sidebar').click()
  }
  const open = button('Quick Chat for Website')
  const guide = await highlight('Open Quick Chat', open, /Quick Chat.*node.*canvas/i, position)
  const chat = page.getByRole('region', { name: 'Quick Chat for Website' })
  const message = chat.getByRole('textbox', { name: 'Message' })
  const sessions = () => page.evaluate(async () => (await window.graphit.connect()).live.chats)
  assert.deepEqual(await sessions(), [])
  return { app, page, button, run, open, guide, chat, message, sessions }
}

test('Next skips the optional dependency and a successful single-node run advances to Quick Chat', async t => {
  const { page, open, guide, message } = await guidedChat(t, { solo: true })
  await open.click()
  await guide.waitFor({ state: 'detached' })
  await message.and(page.locator(':focus')).waitFor()
})

test('Previous and Next revisit completed steps without repeating the project, canvas or run', async t => {
  const { page, button, run, open, guide, message, sessions } = await guidedChat(t, { compact: true })
  const step = name => page.getByRole('group', { name, exact: true })
  assert.equal(await button('Next').count(), 0)
  for (const title of history.toReversed()) {
    await button('Previous').click()
    await step(title).waitFor()
    assert.ok(await button('Next').isEnabled())
  }
  assert.equal(await button('Previous').count(), 0)
  for (const title of history.slice(1)) {
    await button('Next').click()
    await step(title).waitFor()
  }
  await button('Next').click()
  await page.getByRole('group', { name: /^(Open Quick Chat|Show sidebar)$/ }).waitFor()
  if (await step('Show sidebar').isVisible()) await button('Show sidebar').click()
  await guide.waitFor()
  assert.equal(await button('Next').count(), 0)
  const { projects, canvases } = await page.evaluate(() => window.graphit.load())
  assert.deepEqual(projects.map(p => p.id), [run.projectId])
  assert.deepEqual(canvases.map(c => c.id), [run.canvasId])
  assert.equal(canvases[0].run.dispatchId, run.dispatchId)
  assert.deepEqual(canvases[0].graph, run.graph)
  assert.deepEqual(await sessions(), [])
  await open.click()
  await message.and(page.locator(':focus')).waitFor()
  await guide.waitFor({ state: 'detached' })
})

for (const colorScheme of ['light', 'dark']) {
  for (const compact of [false, true]) {
    test(`Settings through Quick Chat with the sidebar ${compact ? 'collapsed' : 'docked'} in ${colorScheme} mode`, async t => {
      const { page, button, run, open, guide, chat, message, sessions } = await guidedChat(t, { colorScheme, compact })
      await open.click()
      await guide.waitFor({ state: 'detached' })
      assert.equal(await page.locator('.driver-overlay').count(), 0)
      assert.equal(await open.getAttribute('aria-describedby'), null)
      await message.and(page.locator(':focus')).waitFor()
      assert.equal(await message.inputValue(), '')
      await page.keyboard.type('Unsent draft')
      assert.ok(await button('Send message').isEnabled())
      assert.deepEqual((await sessions()).map(({ projectId, turns }) => ({ projectId, turns })),
        [{ projectId: run.projectId, turns: [] }])

      await button('Minimize chat').click()
      await chat.waitFor({ state: 'hidden' })
      await button('Chat for Website').click()
      assert.equal(await message.inputValue(), 'Unsent draft')
      if (compact) await page.keyboard.press('Escape')
      else await button('Hide sidebar').click()
      await button('Show sidebar').click()
      await button('Close chat').click()
      await open.and(page.locator(':focus')).waitFor()
      assert.deepEqual(await sessions(), [])
      assert.equal(await button('Skip').count(), 0)
    })
  }
}

test('another project’s chat leaves the guided Quick Chat reachable by keyboard', async t => {
  const { app, page, button, open, guide, message } = await guidedChat(t)
  const reports = join(await app.evaluate(({ app }) => app.getPath('userData')), 'Reports')
  mkdirSync(reports)
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, reports)
  await button('New Project').click()
  await button('Quick Chat for Reports').click()
  await page.getByRole('region', { name: 'Quick Chat for Reports' }).waitFor()
  assert.ok(await guide.isVisible())

  await button('Hide sidebar').click()
  await page.getByRole('group', { name: 'Show sidebar' }).waitFor()
  await button('Show sidebar').click()
  await guide.waitFor()
  await open.and(page.locator(':focus')).waitFor()
  await page.keyboard.press('Enter')
  await guide.waitFor({ state: 'detached' })
  await message.and(page.locator(':focus')).waitFor()
})

test('the tour waits for Quick Chat registration and allows retry after a rejected open', async t => {
  const { app, page, button, open, guide, message } = await guidedChat(t)
  const win = await app.browserWindow(page)
  const reject = await win.evaluateHandle(win => {
    const { promise, resolve } = Promise.withResolvers()
    win.webContents.ipc.handleOnce('open-chat', () => promise)
    return () => resolve({ error: 'Chat unavailable' })
  })
  await open.click()
  await message.waitFor()
  assert.ok(await guide.isVisible())
  await reject.evaluate(reject => reject())
  await page.getByRole('alert').filter({ hasText: 'Chat unavailable' }).waitFor()
  await button('Dismiss').click()
  await guide.waitFor()
  await open.click()
  await guide.waitFor({ state: 'detached' })
  await message.and(page.locator(':focus')).waitFor()
})

// Hold the actual completion notification until after the desktop reply.
async function runWithDelayedEnd({ app, page, button, question, saved, answer }) {
  const win = await app.browserWindow(page)
  const release = await win.evaluateHandle(win => {
    const frame = win.webContents.mainFrame
    const send = frame.send.bind(frame)
    let deliver
    frame.send = (channel, ...args) => {
      if (channel !== 'run-ended') return send(channel, ...args)
      frame.send = send
      deliver = () => send(channel, ...args)
    }
    return () => deliver()
  })
  await button('Run').click()
  await question.waitFor()
  assert.equal((await saved()).run.status, 'running')
  await answer()
  await button('Run').waitFor()
  const { run } = await saved()
  assert.equal(run.status, 'completed')
  return { win, run, release: () => release.evaluate(deliver => deliver()) }
}

test('Run validates skipped instructions and the guide waits for the matching run result and end event', async t => {
  const ui = await guidedRun(t, { skipInstructions: true })
  const { page, button, guide, instructions, saved, completed } = ui
  await button('Run').click()
  await page.getByRole('alert').filter({ hasText: 'Add instructions to this node before running.' }).waitFor()
  await button('Dismiss').click()
  await guide.waitFor()
  assert.equal((await saved()).run, undefined)
  assert.equal(await instructions.inputValue(), '')
  await instructions.fill('Check links')

  const { win, run, release } = await runWithDelayedEnd(ui)
  await win.evaluate((win, run) => {
    win.webContents.send('run-ended', 'other-canvas', run.dispatchId, undefined, { ...run, canvasId: 'other-canvas' })
    win.webContents.send('run-ended', run.canvasId, 'other-dispatch', undefined, { ...run, dispatchId: 'other-dispatch' })
  }, run)
  await button('Canvas menu').click()
  await button('Mark as done').click()
  assert.equal((await saved()).completed, true)
  await guide.waitFor()
  await release()
  await completed()
})

test('editing the Start Node before a delayed end event keeps the tour open', async t => {
  const ui = await guidedRun(t)
  const { release } = await runWithDelayedEnd(ui)
  const output = ui.inspector.getByRole('heading', { name: 'Output' })
  await output.waitFor()
  await ui.instructions.fill('Check images')
  await output.waitFor({ state: 'detached' })
  await release()
  assert.equal((await ui.saved()).run.nodes[0].status, 'stale')
  await ui.guide.waitFor()
})

test('a stopped Start Node can be retried but the tour waits for Resume to finish the second node', async t => {
  const { app, page, button, instructions, inspector, question, saved, answer, completed } = await guidedRun(t)
  const win = await app.browserWindow(page)
  await win.evaluate(win => win.setSize(...win.getMinimumSize()))
  await button('Show sidebar').waitFor()
  await button('Run').click()
  await question.waitFor()
  await page.locator('header').getByRole('button', { name: 'Stop' }).click()
  await inspector.getByRole('heading', { name: 'Stopped' }).waitFor()
  await button('Resume').waitFor()
  const resume = page.getByRole('group', { name: 'Resume the run', exact: true })
  await checkGuide(resume, 'Resume the run', /Resume.*completed/i, '8 of 9')
  const { run } = await saved()
  assert.equal(run.status, 'stopped')
  assert.equal(await instructions.inputValue(), 'Check links')
  await button('Retry node').click()
  await answer()
  await resume.waitFor()
  const { run: retry } = await saved()
  assert.notEqual(retry.dispatchId, run.dispatchId)
  assert.equal(retry.status, 'completed')
  assert.deepEqual(retry.nodes.map(node => node.status), ['completed', 'ready'])
  await button('Resume').click()
  const resumed = await completed()
  assert.deepEqual(resumed.nodes.map(node => node.status), ['completed', 'completed'])
})
