// After npm run build, run node tests/project-pins.test.mjs from the project root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

// A local stand-in captures the actual input delivered to each project.
async function appServer() {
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
      require('node:fs').writeFileSync('input.txt', params.input.map(item => item.text).join('\n'))
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      let output = 'Reviewed ' + params.input[0].text
      if (params.outputSchema || params.input[0].text === 'Choose a page') {
        const questions = params.outputSchema ? [
          { id: 'format', question: 'Which edition?', options: [{ label: 'Print' }, { label: 'Screen' }] },
          { id: 'language', question: 'Which language?' },
          { id: 'code', question: 'Preview code', isSecret: true },
        ] : [{ id: 'page', question: 'Which page?' }]
        event('item/tool/requestUserInput', { questions }, 'question')
        const { answers } = JSON.parse((await input.next()).value).result
        if (!Object.keys(answers).length) output = 'Question canceled'
        else if (params.outputSchema) output = answers.code.answers[0] === 'fixture-only'
          ? answers.format.answers[0] + ' in ' + answers.language.answers[0] : 'Wrong code'
        else output = 'Check ' + answers.page.answers[0]
      }
      const text = params.outputSchema ? JSON.stringify({ status: 'completed', output, additions: [] }) : output
      event('item/completed', { item: { id: turnId, type: 'agentMessage', phase: 'final_answer', text } })
      event('turn/completed', { turn: { id: turnId, status: 'completed' } })
    } else send({ id, result: {} })
  }
}

const button = (panel, name) => panel.getByRole('button', { name, exact: true })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const prompt = panel => panel.getByRole('form', { name: 'Codex needs your input' })
const toggle = 'Pin question and answer'

function fixture(t, websitePins) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-pins-')))
  t.after(() => rmSync(profile, { recursive: true, force: true, maxRetries: 10 }))
  const projects = ['Website', 'Reports'].map(id => ({ id, folder: join(profile, id) }))
  projects[0].pins = websitePins
  for (const { folder } of projects) {
    mkdirSync(folder)
    writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  }
  const tabs = ['Homepage', 'About', 'Summary']
  writeFileSync(join(profile, 'library.json'), JSON.stringify({ projects, canvases: tabs, tabs, activeId: 'Homepage' }))
  for (const id of tabs) {
    const folder = join(profile, 'canvases', id)
    mkdirSync(folder, { recursive: true })
    // Deliberately reuse node IDs across canvases and projects.
    const node = { id: 'review', title: 'Review', instruction: 'Review the copy.', x: 0, y: 0 }
    const output = '**Keep headings short.**\n\nConsider adding an illustration.'
    writeFileSync(join(folder, 'canvas.json'), JSON.stringify({
      id, projectId: id === 'Summary' ? 'Reports' : 'Website', graph: { title: id, nodes: [node], edges: [] },
      progress: [{ nodeId: node.id, status: 'completed', output }], activity: [],
    }))
  }
  async function session(check) {
    const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
    delete env.ELECTRON_RUN_AS_NODE
    const app = await _electron.launch({
      cwd: fileURLToPath(new URL('..', import.meta.url)), args: ['.', '--user-data-dir=' + profile], env,
    })
    try {
      assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
      const page = await app.firstWindow()
      await page.getByRole('tab', { name: 'Homepage' }).waitFor()
      if (!await button(page, 'Quick Chat for Website').isVisible()) await button(page, 'Show sidebar').click()
      await check(page)
    } finally {
      await app.close()
    }
  }
  const input = (project = 'Website') => readFileSync(join(profile, project, 'input.txt'), 'utf8')
  const saved = () => readFileSync(join(profile, 'library.json'), 'utf8')
  return { session, input, saved }
}

async function manage(page, project = 'Website') {
  const name = 'Project pins for ' + project
  await button(page, name).click()
  return dialog(page, name)
}

async function run(page) {
  await button(page, 'Run').click()
  await button(page, 'Show Review').click()
  const form = prompt(page.getByRole('complementary', { name: 'Node' }))
  await form.waitFor()
  return form
}

test('confirmed passages and choices retain source and scope across restart and stay in their project', async t => {
  const { session, input, saved } = fixture(t)
  await session(async page => {
    await page.emulateMedia({ colorScheme: 'light' })
    await button(page, 'Review').click()
    const panel = page.getByRole('group', { name: 'Result', exact: true })
    const editor = dialog(page, 'Pin result')
    await button(panel, 'Pin result').click()
    await editor.getByLabel('Pin text').fill('API_KEY=fixture')
    assert.ok(await button(editor, 'Confirm pin').isDisabled())
    await button(editor, 'Cancel').click()
    await page.emulateMedia({ colorScheme: 'dark' })
    await panel.getByRole('strong').selectText()
    await button(panel, 'Pin result').click()
    assert.equal(await editor.getByLabel('Pin text').inputValue(), 'Keep headings short.')
    await editor.getByLabel('Pin kind').selectOption('objective')
    await button(editor, 'Confirm pin').click()
    await editor.waitFor({ state: 'hidden' })

    const form = await run(page)
    assert.match(input(), /Keep headings short/)
    assert.doesNotMatch(input(), /illustration|API_KEY/)
    assert.equal(await button(form, toggle).count(), 2)
    await form.getByLabel('Which edition?').selectOption('Print')
    await button(form, toggle).first().click()
    await form.getByLabel('Pin kind').selectOption('constraint')
    await form.getByLabel('Pin scope').selectOption('node')
    await page.emulateMedia({ colorScheme: 'light' })
    await form.getByLabel('Which language?').fill('French')
    await button(form, toggle).last().click()
    await form.getByLabel('Pin scope').last().selectOption('canvas')
    await form.getByLabel('Preview code').fill('fixture-only')
    await button(form, 'Send').click()
    await panel.getByText('Print in French', { exact: true }).waitFor()
    await button(page, 'Run').waitFor()
    assert.doesNotMatch(saved(), /fixture-only|illustration|Screen|API_KEY/)
  })

  await session(async page => {
    const list = await manage(page)
    const pins = list.getByRole('listitem')
    await pins.filter({ hasText: 'Keep headings short.' }).getByText('Result · Homepage · Review').waitFor()
    assert.equal(await pins.count(), 3)
    const edition = pins.filter({ hasText: 'Which edition?' })
    assert.match(await edition.innerText(), /Choice · Homepage · Review/)
    assert.ok(await edition.getByText('Constraint').isVisible())
    assert.ok(await edition.getByText('Node', { exact: true }).isVisible())
    await button(list, 'Close project pins').click()
    const other = await manage(page, 'Reports')
    await other.getByText('No project pins').waitFor()
    await button(other, 'Close project pins').click()

    for (const name of ['Homepage', 'About', 'Summary']) {
      await page.getByRole('tab', { name }).click()
      const form = await run(page)
      const text = input(name === 'Summary' ? 'Reports' : 'Website')
      assert.equal(text.includes('Keep headings short.'), name !== 'Summary')
      assert.equal(text.includes('Which edition?'), name === 'Homepage')
      assert.equal(text.includes('French'), name === 'Homepage')
      assert.doesNotMatch(text, /fixture-only|illustration|Screen|API_KEY/)
      await button(form, 'Cancel').click()
      await button(page, 'Run').waitFor()
    }
  })
})

test('Quick Chat rejects new pins and receives revisions and retirements of saved choices and results', async t => {
  const source = { chatId: 'previous', turn: 3, attemptId: 'previous-reply' }
  const savedPins = [
    { id: 'choice', revision: 1, scope: 'project', kind: 'decision', text: 'Which page?\nContact',
      source: { ...source, requestId: 1, fieldIndex: 0 } },
    { id: 'result', revision: 1, scope: 'project', kind: 'reference', text: 'Check Contact', source },
  ]
  const { session, input, saved } = fixture(t, savedPins)
  await session(async page => {
    const name = 'Quick Chat for Website'
    await page.evaluate(() => {
      window.graphit.onPrompt(requests => { window.pending = requests })
    })
    await button(page, name).click()
    const chat = page.getByRole('region', { name })
    const form = prompt(chat)
    const resultFor = text => chat.getByRole('group', { name: 'Result', exact: true }).filter({ hasText: text })
    async function send(message) {
      await button(chat, 'Send message').waitFor()
      const field = chat.getByRole('textbox', { name: 'Message' })
      await field.fill(message)
      await field.press('Enter')
    }
    async function answer(value) {
      await send('Choose a page')
      await form.getByRole('heading', { name: 'Which page?' }).waitFor()
      const pageName = form.getByRole('textbox', { name: 'Custom answer' })
      await pageName.fill(value)
      assert.equal(await button(form, toggle).count(), 0)
      assert.equal(await form.getByLabel('Pin scope').count(), 0)
      return pageName
    }
    await page.emulateMedia({ colorScheme: 'light' })
    await answer('Archive')
    await button(form, 'Cancel').click()
    await resultFor('Question canceled').waitFor()
    const pageName = await answer('Blog')
    await pageName.fill('News')
    await button(form, 'Send answer').click()
    await resultFor('Check News').waitFor()
    assert.equal(await button(chat, 'Pin result').count(), 0)

    await page.emulateMedia({ colorScheme: 'dark' })
    await answer('Support')
    const [request] = await page.evaluate(() => window.pending)
    assert.ok(request.chatId && request.attemptId)
    // A client using the old pin actions cannot save even a matching live answer or result.
    await assert.rejects(page.evaluate(({ id, attemptId }) => window.graphit.answerPrompt(id, attemptId,
      { action: 'send', values: { page: 'Support' } }, [{ fieldIndex: 0, kind: 'decision', scope: 'project' }]), request))
    await button(form, 'Send answer').click()
    await resultFor('Check Support').waitFor()
    assert.equal(await button(chat, 'Pin result').count(), 0)
    await assert.rejects(page.evaluate(({ chatId, attemptId }) => window.graphit.pinResult('Website',
      { chatId, turn: 3, attemptId }, 'Check Support', { kind: 'reference', scope: 'project', text: 'Check Support' }), request))
    assert.deepEqual(JSON.parse(saved()).projects[0].pins, savedPins)
    await send('links')
    await chat.getByText('Reviewed links').waitFor()
    assert.match(input(), /Which page\?/)
    assert.match(input(), /Check Contact/)
    assert.doesNotMatch(input(), /Archive|Blog|News|Check Support/)

    const list = await manage(page)
    const pins = list.getByRole('listitem')
    await pins.filter({ hasText: 'Which page?' }).getByText(/Choice · Quick Chat · Turn 3/).waitFor()
    assert.equal(await pins.count(), 2)
    const result = pins.filter({ hasText: 'Check Contact' })
    assert.ok(await result.getByText('Result · Quick Chat · Turn 3').isVisible())
    await button(result, 'Edit pin').click()
    const edit = dialog(page, 'Edit pin')
    assert.equal(await edit.getByLabel('Pin scope').inputValue(), 'project')
    await edit.getByLabel('Pin text').fill('Use the help center.')
    await button(edit, 'Save changes').click()
    await list.getByText('Use the help center.').waitFor()
    await button(list, 'Close project pins').click()
    await send('navigation')
    await chat.getByText('Reviewed navigation').waitFor()
    assert.match(input(), /Use the help center/)
    assert.doesNotMatch(input(), /Check Contact/)

    await manage(page)
    for (const text of ['Which page?', 'Use the help center.']) {
      await button(pins.filter({ hasText: text }), 'Retire pin').click()
      await button(dialog(page, 'Retire pin'), 'Confirm retirement').click()
    }
    await list.getByText('No project pins').waitFor()
    await button(list, 'Close project pins').click()
    await send('footer')
    await chat.getByText('Reviewed footer').waitFor()
    assert.match(input(), /"projectPins":\[\]/)
    assert.doesNotMatch(input(), /Contact|help center/)
  })
  await session(async page => {
    await (await manage(page)).getByText('No project pins').waitFor()
  })
})
