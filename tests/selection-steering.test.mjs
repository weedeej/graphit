// After npm run build, run node tests/selection-steering.test.mjs from the project root.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { button, field, openResultProject, result } from './result-project.mjs'

// Keep each task open and record what actually arrives at its Codex turn.
async function appServer() {
  const { appendFileSync, writeFileSync } = require('node:fs')
  const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid)
  let turnId, task, reference, turns = 0
  for await (const line of input) {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'thread/start') {
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      turnId = threadId + '-' + ++turns
      const node = params.outputSchema && JSON.parse(params.input[0].text)
      task = node ? node.graph : 'Quick Chat'
      reference = node?.references?.[0]?.id
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      const preview = !node && params.input[0].text === 'Show checkout'
      const text = preview ? '<!doctype html><button id="buy">Buy now</button><p>Unrelated details</p>' : 'Working on ' + task
      const item = { id: turnId, type: 'agentMessage', phase: preview ? 'final_answer' : 'commentary', text }
      send({ method: 'item/completed', params: { threadId, turnId, item } })
      if (preview) send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    } else if (method === 'turn/steer') {
      const text = params.input[0].text
      appendFileSync('deliveries', JSON.stringify({ task, text }) + '\n')
      if (params.threadId !== threadId || params.expectedTurnId !== turnId) {
        send({ id, error: { code: -32602, message: 'Wrong turn' } })
        continue
      }
      send({ id, result: { turnId } })
      if (!text.includes('@Report')) continue
      const access = {}
      for (const [name, canvasId] of [['Copy', reference], ['Report', 'report']]) {
        send({ id: name, method: 'item/tool/call', params: {
          threadId, turnId, callId: name, tool: 'graphit_canvas_progress', arguments: { canvasId },
        } })
        access[name] = JSON.parse((await input.next()).value).result.success
      }
      writeFileSync('access', JSON.stringify(access))
    } else send({ id, result: {} })
  }
}

async function project(t) {
  const output = '**Keep the footer** in [review.ts](src/review.ts:2).'
  const { page, folder, inspector, canvases } = await openResultProject(t, { output })
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  const log = join(folder, 'deliveries')
  writeFileSync(log, '')
  const deliveries = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  const panel = result(inspector)
  const review = page.getByRole('dialog', { name: 'Steer agent' })
  const target = review.getByRole('combobox', { name: 'Target' })
  const guidance = field(review, 'Guidance')
  const selection = field(review, 'Selection')
  const submit = button(review, 'Send guidance')
  async function send(label, instruction) {
    await guidance.fill(instruction)
    assert.ok(await submit.isDisabled())
    await target.selectOption({ label })
    const text = await review.getByLabel('Message', { exact: true }).textContent()
    assert.ok(text.includes(instruction))
    await submit.click()
    await review.waitFor({ state: 'hidden' })
    return text
  }
  async function start(title, instruction) {
    await button(page, 'Add canvas').click()
    await page.getByRole('tab', { name: 'Untitled canvas', selected: true }).waitFor()
    await field(page, 'Canvas title').fill(title)
    await button(page, 'Start Node').click()
    await field(inspector, 'Instructions').fill(instruction)
    if (instruction.includes('@')) await page.getByRole('option', { name: 'Copy In tabs' }).click()
    await button(page, 'Run').click()
    await page.getByRole('log').getByText('Working on ' + title).waitFor()
  }
  await start('Copy', 'Review wording')
  await start('Layout', 'Check @cop')
  await page.getByRole('tab', { name: 'Report' }).click()
  return { page, folder, canvases, inspector, panel, review, target, guidance, selection, submit, send, deliveries }
}

test('moving the canvas and cancelling are inert, edited code reaches only the chosen turn with its original access', async t => {
  const { page, folder, canvases, panel, review, target, guidance, selection, submit, send, deliveries } = await project(t)
  const node = button(page, 'Inspect pages')
  const { x, y } = await node.boundingBox()
  await page.keyboard.down('Space')
  await page.mouse.move(x - 20, y - 20)
  await page.mouse.down()
  await page.mouse.move(x + 20, y + 10, { steps: 5 })
  await page.mouse.up()
  await page.keyboard.up('Space')
  assert.notEqual((await node.boundingBox()).x, x)
  assert.ok(!await review.isVisible())
  await node.click()
  await button(panel, 'Open source').click()
  const attach = button(panel, 'Attach selected code')
  assert.ok(await attach.isDisabled())
  const line = panel.getByText('export const footer = false', { exact: true })
  await line.selectText()
  await attach.click()
  assert.equal(await selection.inputValue(), 'export const footer = false')
  await target.selectOption({ label: 'Copy · Start Node' })
  await guidance.fill('Discard this')
  await button(review, 'Cancel').click()
  await line.selectText()
  await attach.click()
  assert.equal(await guidance.inputValue(), '')
  assert.deepEqual(deliveries(), [])
  await selection.fill('const footer = true // @Report')
  const text = await send('Layout · Start Node', 'Use this setting')
  assert.match(text, /review\.ts:2[\s\S]*const footer = true \/\/ @Report/)
  assert.doesNotMatch(text, /Preview|false|Discard this/)
  await t.waitFor(() => assert.deepEqual(JSON.parse(readFileSync(join(folder, 'access'), 'utf8')), { Copy: true, Report: false }))

  // End the selected turn while the review is still open. Another task remains live.
  await button(panel, 'Close source').click()
  await panel.getByRole('strong').selectText()
  await button(panel, 'Steer result').click()
  await target.selectOption({ label: 'Copy · Start Node' })
  await guidance.fill('Now obsolete')
  assert.ok(await submit.isEnabled())
  const copy = (await canvases()).find(doc => doc.graph.title === 'Copy')
  await page.evaluate(id => window.graphit.stop(id), copy.id)
  await review.getByRole('alert').waitFor()
  assert.ok(await submit.isDisabled())
  await button(review, 'Cancel').click()
  assert.deepEqual(deliveries(), [{ task: 'Layout', text }])
})

test('a one-time pin draft, scoped pin and dragged Quick Chat preview each require their own review', async t => {
  const { page, panel, selection, target, send, deliveries } = await project(t)
  await button(page, 'Inspect pages').click()
  const pin = page.getByRole('dialog', { name: 'Pin result' })
  await panel.getByRole('strong').selectText()
  await button(panel, 'Pin result').click()
  await field(pin, 'Pin text').fill('Keep the checkout footer')
  await button(pin, 'Steer once').click()
  assert.equal(await selection.inputValue(), 'Keep the checkout footer')
  const once = await send('Copy · Start Node', 'Keep this wording')
  assert.deepEqual(await page.evaluate(() => window.graphit.listPins('site')), [])

  await panel.getByRole('strong').selectText()
  await button(panel, 'Pin result').click()
  await pin.getByLabel('Pin scope').selectOption('node')
  await button(pin, 'Confirm pin').click()
  await pin.waitFor({ state: 'hidden' })
  await button(page, 'Run').click()
  await page.getByRole('log').getByText('Working on Report').waitFor()
  const name = 'Quick Chat for Website'
  if (!await button(page, name).isVisible()) await button(page, 'Show sidebar').click()
  await button(page, 'Project pins for Website').click()
  await button(page, 'Steer with pin').click()
  assert.equal(await selection.inputValue(), 'Keep the footer')
  assert.equal(await target.getByRole('option', { name: /Copy|Layout/ }).count(), 0)
  assert.deepEqual(deliveries(), [{ task: 'Copy', text: once }])
  const saved = await send('Report · Inspect pages', 'Verify this constraint')

  await button(page, name).click()
  const chat = page.getByRole('region', { name })
  const input = field(chat, 'Message')
  await input.fill('Show checkout')
  await input.press('Enter')
  await button(result(chat), 'Preview UI').waitFor()
  await input.fill('Review checkout')
  await input.press('Enter')
  await chat.getByText('Working on Quick Chat').waitFor()
  await button(result(chat), 'Preview UI').click()
  const preview = page.getByRole('dialog', { name: 'Result preview' })
  const buy = preview.getByTitle('Preview document').contentFrame().getByText('Buy now')
  await buy.waitFor()
  await button(preview, 'Select element').click()
  const from = await buy.boundingBox()
  const to = await button(preview, 'Steer').boundingBox()
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 5 })
  await page.mouse.up()
  const text = await send('Quick Chat', 'Change the label')
  assert.match(text, /Quick Chat · Turn 1[\s\S]*Element #buy/)
  assert.doesNotMatch(text, /Unrelated details/)
  assert.deepEqual(deliveries(), [{ task: 'Copy', text: once }, { task: 'Report', text: saved }, { task: 'Quick Chat', text }])
})

test('a project pin cannot be directed to a node or Quick Chat that detached it', async t => {
  const { page, inspector, panel, review, target, deliveries } = await project(t)
  async function detach(scope) {
    await button(scope, 'Context').click()
    await button(scope, 'Detach Keep the footer').click()
    await button(scope, 'Connect Keep the footer').waitFor()
  }
  await button(page, 'Inspect pages').click()
  await panel.getByRole('strong').selectText()
  await button(panel, 'Pin result').click()
  await button(page, 'Confirm pin').click()
  await detach(inspector)
  await button(page, 'Run').click()
  await page.getByRole('log').getByText('Working on Report').waitFor()
  const name = 'Quick Chat for Website'
  if (!await button(page, name).isVisible()) await button(page, 'Show sidebar').click()
  await button(page, name).click()
  const chat = page.getByRole('region', { name })
  await detach(chat)
  await field(chat, 'Message').fill('Check the page')
  await field(chat, 'Message').press('Enter')
  await chat.getByText('Working on Quick Chat').waitFor()
  await button(chat, 'Minimize chat').click()
  await button(page, 'Project pins for Website').click()
  await button(page, 'Steer with pin').click()
  await target.selectOption({ label: 'Copy · Start Node' })
  assert.equal(await target.getByRole('option', { name: /Report|Quick Chat/ }).count(), 0)
  await button(review, 'Cancel').click()
  assert.deepEqual(deliveries(), [])
})
