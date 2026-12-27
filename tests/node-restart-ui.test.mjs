// Run node tests/node-restart-ui.test.mjs with GRAPHIT_TEST_DIST pointing to the renderer.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test, { after, before } from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

const ordinary = 'Review the notes.'
const possible = 'Restart Graphit if necessary.'
const request = 'Restart Graphit and continue.'
const graph = {
  title: 'Release',
  nodes: [
    { id: 'draft', title: 'Draft', instruction: 'Write the notes.', x: 0, y: 0 },
    { id: 'review', title: 'Review', instruction: possible, x: 414, y: 0 },
  ],
  edges: [{ source: 'draft', target: 'review' }],
}
const restart = panel => panel.getByRole('checkbox', { name: 'Restart Graphit and resume automatically', exact: true })

let browser
before(async () => {
  browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
})
after(() => browser?.close())

async function editor(t, initial = graph, runs) {
  const page = await browser.newPage()
  t.after(() => page.close())
  const session = await page.context().newCDPSession(page)
  await installCanvas(page, initial, runs)
  await page.addInitScript(() => {
    window.graphit.onBuildDecisions = callback => { window.publish = callback; return () => {} }
    window.graphit.onChatProgress = () => () => {}
  })
  await page.goto(pathToFileURL(resolve(process.env.GRAPHIT_TEST_DIST || 'dist', 'index.html')).href)
  const button = name => page.getByRole('button', { name, exact: true })
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const instructions = inspector.getByRole('textbox', { name: 'Instructions' })
  const marker = name => button(name).getByRole('img', { name: /Graphit restart/ })
  async function expectMarker(name, status) {
    const card = button(name)
    await card.waitFor()
    const label = 'Graphit restart ' + status
    if (status) await card.getByRole('img', { name: label, exact: true }).waitFor()
    else await marker(name).waitFor({ state: 'hidden' })
    // React Flow's keyboard help can override aria-description in the accessibility tree.
    const { nodes } = await session.send('Accessibility.getFullAXTree')
    const node = nodes.find(n => n.role.value === 'button' && n.name?.value === name)
    const description = node.description?.value ?? ''
    if (status) assert.ok(description.includes(label), name + ' should announce ' + label + ', got ' + description)
    else assert.doesNotMatch(description, /Graphit restart/)
  }
  return { page, button, instructions, checkbox: restart(inspector), marker, expectMarker }
}

test('a checked node explains the restart on hover and keyboard focus, independently of wording', async t => {
  const initial = structuredClone(graph)
  initial.nodes[1].restartApp = true
  const { page, button, instructions, checkbox, marker, expectMarker } = await editor(t, initial)
  await expectMarker('Draft', null)
  await expectMarker('Review', 'requested')
  const tip = page.getByRole('tooltip').filter({ hasText: 'Graphit restart requested' })
  await marker('Review').hover()
  await tip.waitFor()
  const badge = await marker('Review').boundingBox()
  const box = await tip.boundingBox()
  const center = badge.x + badge.width / 2
  assert.ok(box.x <= center && center <= box.x + box.width, 'The tooltip lines up with the badge')
  assert.ok(box.y + box.height <= badge.y || box.y >= badge.y + badge.height, 'The badge remains visible')
  await button('Draft').hover()
  await tip.waitFor({ state: 'hidden' })
  await button('Review').focus()
  await tip.waitFor()
  await page.keyboard.press('Escape')
  await tip.waitFor({ state: 'hidden' })
  await page.keyboard.press('Enter')
  assert.ok(await checkbox.isChecked())
  await instructions.fill(request)
  await expectMarker('Review', 'requested')
  assert.ok(await checkbox.isChecked())
  await instructions.fill(ordinary)
  await expectMarker('Review', 'requested')
  assert.ok(await checkbox.isChecked())
  await checkbox.uncheck()
  await expectMarker('Review', null)
  assert.equal(await checkbox.isChecked(), false)
})

test('only the checked node requests a restart after reopening', async t => {
  const { page, button, instructions, checkbox, expectMarker } = await editor(t)
  await button('Draft').press('Enter')
  await checkbox.press('Space')
  await expectMarker('Draft', 'requested')
  await button('Close').click()
  await expectMarker('Review', null)
  await button('Review').click()
  assert.equal(await checkbox.isChecked(), false)
  await instructions.fill(request)
  assert.equal(await checkbox.isChecked(), false)
  await expectMarker('Review', null)
  await checkbox.check()
  await expectMarker('Review', 'requested')
  await checkbox.uncheck()
  await instructions.fill(ordinary + ' ' + request)
  await expectMarker('Review', null)
  const reopened = await editor(t, await page.evaluate(() => window.saved))
  await reopened.expectMarker('Review', null)
  await reopened.button('Review').click()
  assert.equal(await reopened.checkbox.isChecked(), false)
  assert.equal(await reopened.instructions.inputValue(), ordinary + ' ' + request)
  await reopened.button('Close').click()
  await reopened.expectMarker('Draft', 'requested')
  await reopened.page.clock.install()
  await reopened.button('Draft').click()
  assert.ok(await reopened.checkbox.isChecked())
  assert.equal(await reopened.instructions.inputValue(), graph.nodes[0].instruction)
  // Toggle after the canvas's one-second interaction window has elapsed.
  await reopened.page.clock.fastForward(1000)
  await reopened.checkbox.press('Space')
  assert.equal(await reopened.checkbox.isChecked(), false, 'Space cancels a saved restart on the first press')
  await reopened.expectMarker('Draft', null)
})

test('Graphit restart state belongs to the running node independently of a worker restart on its edge', async t => {
  const need = { kind: 'runtime', target: 'preview', producerIds: ['draft'], reason: 'Exercise the preview.' }
  const initial = structuredClone(graph)
  initial.nodes[0].restartApp = true
  initial.nodes[1].instruction = ordinary
  initial.nodes[1].needs = [need]
  const { page, button, checkbox, expectMarker } = await editor(t, initial)
  await page.evaluate(need => {
    window.graphit.run = (graph, canvasId) => {
      const record = {
        canvasId, runId: 'release', dispatchId: 'dispatch', nodeId: 'draft', attemptId: 'attempt', source: 'manual',
      }
      const run = {
        graph, canvasId, id: record.runId, dispatchId: record.dispatchId, status: 'running',
        nodes: [
          { nodeId: 'draft', status: 'running', attemptIds: [record.attemptId] },
          { nodeId: 'review', status: 'waiting', attemptIds: [] },
        ],
        buildDecisions: [{ childId: 'review', need, state: 'anticipated', reason: 'Preview is not loaded.' }],
      }
      window.publish({ ...run, appRestarts: [{ ...record, state: 'pending' }] })
      return new Promise(resolve => {
        window.finishRun = () => resolve({
          ...run, status: 'completed', buildDecisions: [],
          nodes: run.nodes.map(node => ({ ...node, status: 'completed' })),
          appRestarts: [{ ...record, state: 'consumed' }],
        })
      })
    }
  }, need)
  await button('Run').click()
  await button('Stop').waitFor()
  await button('Activity').click()
  await page.getByRole('img', { name: 'Restart anticipated for Review' }).waitFor()
  await expectMarker('Review', null)
  await expectMarker('Draft', 'pending')
  await button('Draft').click()
  assert.ok(await checkbox.isDisabled())
  assert.equal(await checkbox.getAttribute('aria-description'), 'Graphit restart pending')
  await page.evaluate(() => window.finishRun())
  await expectMarker('Draft', 'already used for this run')
  await checkbox.uncheck()
  await checkbox.check()
  await expectMarker('Draft', 'requested')
})

test('legacy steering cannot override the saved node checkbox', async t => {
  const { page, button, checkbox, instructions, expectMarker } = await editor(t, {
    title: graph.title, nodes: [graph.nodes[0]], edges: [],
  }, [[{ nodeId: 'draft', status: 'running' }, 'pause', { nodeId: 'draft', status: 'completed', output: 'Reviewed.' }]])
  await page.evaluate(() => {
    const run = window.graphit.run
    window.graphit.run = (graph, canvasId) => {
      const node = { nodeId: 'draft', status: 'running', attemptIds: ['attempt'] }
      window.steer = restartSteering => window.publish({
        graph, canvasId, id: 'release', dispatchId: 'dispatch', status: 'running',
        nodes: [{ ...node, restartSteering }],
      })
      return run(graph, canvasId)
    }
  })
  await button('Run').click()
  await button('Stop').waitFor()
  await button('Draft').click()
  await expectMarker('Draft', null)
  assert.ok(await checkbox.isDisabled())
  for (const [state, instruction] of [
    ['conditional', possible],
    ['requested', request],
    ['cancelled', 'Do not restart Graphit.'],
  ]) {
    await page.evaluate(change => window.steer(change), { state, instruction })
    await expectMarker('Draft', null)
    assert.equal(await checkbox.isChecked(), false)
    assert.equal(await instructions.inputValue(), graph.nodes[0].instruction)
  }
  await page.evaluate(() => window.finishRun())
  await button('Run').waitFor()
  await instructions.fill(request)
  await expectMarker('Draft', null)
  await checkbox.check()
  await expectMarker('Draft', 'requested')
})

test('Resume can retry a failed desktop launch even after the final task completed', async t => {
  const initial = { title: graph.title, nodes: [{ ...graph.nodes[0], restartApp: true }], edges: [] }
  const { page, button, checkbox, expectMarker } = await editor(t, initial, [[
    { nodeId: 'draft', status: 'completed', output: 'Saved work' },
  ]])
  await page.evaluate(() => {
    const run = window.graphit.run
    window.graphit.run = async (graph, canvasId, mode) => {
      window.mode = mode
      if (mode === 'run') await run(graph, canvasId)
      return {
        graph, canvasId, id: 'release', dispatchId: 'dispatch', status: 'interrupted',
        nodes: [{ nodeId: 'draft', status: 'completed', attemptIds: ['attempt'] }],
        appRestarts: [{ nodeId: 'draft', source: 'manual', state: 'failed' }],
      }
    }
  })
  await button('Run').click()
  await expectMarker('Draft', 'failed')
  await button('Draft').click()
  assert.ok(await checkbox.isChecked())
  assert.equal(await checkbox.getAttribute('aria-description'), 'Graphit restart failed')
  await button('Resume').click()
  await t.waitFor(async () => assert.equal(await page.evaluate(() => window.mode), 'resume'))
  await expectMarker('Draft', 'failed')
  await button('Draft').click()
  await page.getByRole('group', { name: 'Result' }).getByText('Saved work', { exact: true }).waitFor()
})

test('editing an upstream task clears a failed restart when it invalidates the checked result', async t => {
  const initial = structuredClone(graph)
  initial.nodes[1].restartApp = true
  const { page, button, instructions, expectMarker } = await editor(t, initial, [[
    { nodeId: 'draft', status: 'completed', output: 'Drafted.' },
    { nodeId: 'review', status: 'completed', output: 'Reviewed.' },
  ]])
  await page.evaluate(() => {
    const run = window.graphit.run
    window.graphit.run = async (graph, canvasId) => {
      await run(graph, canvasId)
      return {
        graph, canvasId, id: 'release', dispatchId: 'dispatch', status: 'interrupted',
        nodes: graph.nodes.map(({ id: nodeId }) => ({ nodeId, status: 'completed' })),
        appRestarts: [{ nodeId: 'review', source: 'manual', state: 'failed' }],
      }
    }
  })
  await button('Run').click()
  await expectMarker('Review', 'failed')
  await button('Resume').waitFor()
  await button('Draft').click()
  await instructions.fill('Replace the draft.')
  await expectMarker('Review', 'requested')
  assert.equal(await button('Resume').count(), 0)
})

test('Quick Chat keeps the restart choice with its draft and clears it after sending', async t => {
  const { page, button } = await editor(t)
  await page.evaluate(() => {
    window.graphit.sendChat = (id, project, text, settings, mentions, preferences, defaults, context, restartApp) =>
      new Promise(resolve => {
        window.sent = { text, restartApp }
        window.reply = resolve
      })
  })
  const name = 'Quick Chat for Example'
  const chat = page.getByRole('region', { name })
  const input = chat.getByRole('textbox', { name: 'Message' })
  const checkbox = restart(chat)
  await button(name).click()
  await input.fill(possible)
  assert.equal(await checkbox.getAttribute('aria-description'), null)
  assert.equal(await checkbox.isChecked(), false)
  await checkbox.check()
  await input.fill(ordinary)
  await button('Minimize chat').click()
  await button(name).click()
  assert.ok(await checkbox.isChecked())
  await input.press('Enter')
  await chat.getByRole('status', { name: 'Waiting for reply' }).waitFor()
  assert.ok(await checkbox.isChecked() && await checkbox.isDisabled())
  assert.deepEqual(await page.evaluate(() => window.sent), { text: ordinary, restartApp: true })
  await page.evaluate(() => window.reply('Reviewed.'))
  await chat.getByText('Reviewed.', { exact: true }).waitFor()
  assert.equal(await checkbox.isChecked(), false)
  await input.fill(request)
  assert.equal(await checkbox.isChecked(), false)
  await checkbox.check()
  await checkbox.uncheck()
  await input.press('Enter')
  await chat.getByRole('status', { name: 'Waiting for reply' }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.sent), { text: request, restartApp: false })
  await page.evaluate(() => window.reply('Cancelled.'))
  await chat.getByText('Cancelled.', { exact: true }).waitFor()
})

test('Quick Chat ignores steering and keeps a checked reply separate from the next draft', async t => {
  const { page, button } = await editor(t)
  await page.evaluate(() => {
    window.graphit.onChatProgress = callback => { window.receive = callback; return () => {} }
    window.graphit.sendChat = id => new Promise(resolve => {
      window.restart = (steering, pending) => window.receive({ kind: 'app-restart', restart: { steering, pending } }, id)
      window.reply = resolve
    })
  })
  const name = 'Quick Chat for Example'
  const chat = page.getByRole('region', { name })
  const input = chat.getByRole('textbox', { name: 'Message' })
  const checkbox = restart(chat)
  const badge = chat.getByRole('img', { name: 'Graphit restart pending' })
  const close = button('Close chat')
  await button(name).click()
  async function send(text) {
    await input.fill(text)
    await input.press('Enter')
    await chat.getByRole('status', { name: 'Waiting for reply' }).waitFor()
    assert.ok(await checkbox.isDisabled())
    assert.equal(await badge.count(), 0)
  }
  async function update(steering, pending, checked, description) {
    await page.evaluate(([state, ready]) => window.restart(state, ready), [steering, pending])
    await t.waitFor(async () => assert.equal(await checkbox.getAttribute('aria-description'), description))
    assert.equal(await checkbox.isChecked(), checked)
  }
  await checkbox.check()
  await send(ordinary)
  assert.ok(await checkbox.isChecked())
  await update('cancelled', false, true, 'Graphit restart requested')
  await update(undefined, true, true, 'Graphit restart pending')
  await page.evaluate(() => window.reply('Reviewed.'))
  await badge.waitFor()
  assert.ok(await checkbox.isEnabled())
  assert.equal(await checkbox.isChecked(), false)
  assert.equal(await close.getAttribute('aria-description'), 'Graphit restart pending')
  await button('Minimize chat').click()
  await button(name).click()
  await badge.waitFor()
  assert.equal(await badge.innerText(), 'Restart pending')

  await send(request)
  assert.equal(await close.getAttribute('aria-description'), null)
  await update('requested', false, false, null)
  await page.evaluate(() => window.reply('Cancelled.'))
  await chat.getByText('Cancelled.', { exact: true }).waitFor()
  assert.equal(await badge.count(), 0)
  assert.equal(await close.getAttribute('aria-description'), null)
})
