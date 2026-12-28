// Run node tests/node-chat-integration.test.mjs against dist or GRAPHIT_TEST_DIST.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const message = scope => scope.getByRole('textbox', { name: 'Message' })
const answer = scope => scope.getByRole('textbox', { name: 'Custom answer' })

async function openWorkspace(t) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
  await page.addInitScript(() => {
    const project = { id: 'site', folder: 'C:\\Projects\\Website' }
    // The same node and field IDs may exist on different canvases.
    const nodeId = 'layout'
    const canvases = ['Home', 'Search'].map(id => ({
      id, projectId: project.id, activity: [],
      graph: {
        title: id, edges: [],
        nodes: [{ id: nodeId, title: 'Build layout', instruction: 'Design ' + id, x: 0, y: 0 }],
      },
      progress: [{ nodeId, status: 'running' }],
      usageAttempts: [{ nodeId, attemptId: id, status: 'running' }],
    }))
    const prompt = {
      title: 'Codex needs your input',
      fields: [{
        id: 'position', label: 'Where should the hero artwork appear?', type: 'select', required: true,
        allowOther: true, options: [{ label: 'Beside', value: 'side' }, { label: 'Below', value: 'bottom' }],
      }],
      actions: [{ id: 'send', label: 'Send', primary: true }, { id: 'cancel', label: 'Cancel' }],
    }
    window.questions = canvases.map(({ id }, index) => ({
      id: index + 1, canvasId: id, nodeId, attemptId: id, prompt,
    }))
    const listeners = new Set()
    window.ready = (target, id) => { for (const callback of listeners) callback(target, id) }
    window.replies = []
    window.guidance = []
    window.graphit = {
      connect: async () => ({
        projects: [project], canvases, tabs: canvases.map(canvas => canvas.id), activeId: 'Home',
        live: {
          runs: canvases.map(({ id }) => ({ canvasId: id, dispatchId: id, stopping: false })),
          steers: canvases.map(({ id }) => ({ target: { canvasId: id, nodeId }, steerId: id + '-turn' })),
          prompts: [], chats: [],
        },
      }),
      setTabs: async () => {},
      onPrompt: callback => { window.showPrompts = callback; return () => {} },
      onUsage: callback => { window.usage = callback; return () => {} },
      onProgress: callback => { window.progress = callback; return () => {} },
      onRunEnded: callback => { window.ended = callback; return () => {} },
      onChatProgress: callback => { window.chatProgress = callback; return () => {} },
      onSteerReady: callback => { listeners.add(callback); return () => listeners.delete(callback) },
      steer: async (id, text) => { window.guidance.push({ id, text }) },
      answerPrompt: (id, attemptId, response, pins) => {
        window.replies.push({ id, attemptId, response, pins })
        return new Promise((resolve, reject) => {
          window.accept = resolve
          window.reject = () => reject(new Error('Reply rejected'))
        })
      },
    }
  })
  await page.goto(pathToFileURL(resolve(process.env.GRAPHIT_TEST_DIST || 'dist', 'index.html')).href)
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const card = button(page, 'Build layout')
  const tab = name => page.getByRole('tab', { name, exact: true })
  await button(page, 'Build layout running').click()
  await message(inspector).waitFor()
  return { page, inspector, card, tab }
}

test('a failed reply stays with its canvas and view through selection changes and a retry', async t => {
  const { page, inspector, card, tab } = await openWorkspace(t)
  await message(inspector).fill('Keep the headline short')
  await page.evaluate(() => {
    const home = window.questions[0]
    const fields = [{ id: 'code', label: 'Private code', type: 'password', required: true }]
    window.showPrompts([...window.questions, { ...home, id: 3, prompt: { ...home.prompt, fields } }])
  })
  const waiting = button(page, 'Build layout needs input')
  assert.equal(await waiting.getAttribute('aria-pressed'), 'true')
  assert.equal(await card.getAttribute('aria-description'), 'Waiting for input')
  const code = inspector.getByLabel('Private code')
  await code.fill('fixture-only')
  assert.equal(await card.getByLabel('Private code').inputValue(), '')
  await button(card, 'Beside').click()
  await answer(inspector).fill('Under the heading')
  const pin = button(inspector, 'Pin question and answer')
  await pin.click()
  await answer(inspector).press('Enter')
  assert.ok(await button(card, 'Send answer').isDisabled())
  await answer(card).press('Escape')

  await tab('Search').click()
  await waiting.click()
  assert.equal(await inspector.getByLabel('Instructions').inputValue(), 'Design Search')
  assert.equal(await answer(inspector).inputValue(), '')
  await answer(inspector).fill('Near the search box')
  await page.evaluate(() => window.reject())
  assert.equal(await inspector.getByRole('alert').count(), 0)
  assert.equal(await pin.getAttribute('aria-pressed'), 'false')

  await tab('Home').click()
  assert.equal(await answer(inspector).inputValue(), 'Under the heading')
  assert.equal(await code.inputValue(), '', 'A private value must not be restored with the ordinary draft')
  assert.equal(await pin.getAttribute('aria-pressed'), 'true')
  assert.equal(await button(card, 'Beside').getAttribute('aria-pressed'), 'true')
  assert.match(await inspector.getByRole('alert').innerText(), /Reply rejected/)
  await button(inspector, 'Send answer').click()
  await page.evaluate(() => window.accept())
  // Delivery can be acknowledged before the registry withdraws the prompt.
  assert.ok(await button(card, 'Send answer').isDisabled())
  await answer(card).press('Enter')
  const reply = {
    id: 1, attemptId: 'Home', response: { action: 'send', values: { position: 'Under the heading' } },
    pins: [{ fieldIndex: 0, kind: 'decision', scope: 'project' }],
  }
  assert.deepEqual(await page.evaluate(() => window.replies), [reply, reply])
  assert.deepEqual(await page.evaluate(() => window.guidance), [])
  await page.evaluate(() => window.showPrompts([window.questions[1]]))
  assert.equal(await message(inspector).inputValue(), 'Keep the headline short')
  assert.equal(await button(page, 'Build layout running').getAttribute('aria-pressed'), 'true')
  assert.equal(await card.getAttribute('aria-description'), null)
  await message(inspector).press('Enter')
  assert.deepEqual(await page.evaluate(() => window.guidance), [{ id: 'Home-turn', text: 'Keep the headline short' }])
  await tab('Search').click()
  assert.equal(await answer(inspector).inputValue(), 'Near the search box')
})

test('resuming a node returns focus to steering unless the user has moved elsewhere', async t => {
  const { page, inspector } = await openWorkspace(t)
  const title = page.getByRole('textbox', { name: 'Canvas title' })
  async function ask(id) {
    await page.evaluate(id => window.showPrompts([{ ...window.questions[0], id }]), id)
    await answer(inspector).fill('Above the text')
  }
  async function resume(focused) {
    await page.evaluate(() => { window.accept(); window.showPrompts([]) })
    await message(inspector).waitFor()
    assert.ok(await focused.evaluate(field => document.activeElement === field))
  }
  await ask(1)
  await answer(inspector).press('Enter')
  await resume(message(inspector))
  await ask(2)
  await button(inspector, 'Send answer').click()
  await resume(message(inspector))
  await ask(3)
  await answer(inspector).press('Enter')
  await title.focus()
  await resume(title)
})

test('Stop and Retry retire the old question and steering target before the next turn is ready', async t => {
  const { page, inspector, card } = await openWorkspace(t)
  await page.evaluate(() => {
    window.graphit.stop = async () => {}
    window.graphit.run = (_graph, canvasId, { retry: nodeId }) => {
      window.progress({ nodeId, status: 'running' }, canvasId)
      window.usage({ nodeId, attemptId: 'retry', status: 'running' }, canvasId)
      window.showPrompts([window.questions[0]])
      return new Promise(resolve => { window.finish = resolve })
    }
  })
  await message(inspector).fill('Do not reuse this')
  await page.evaluate(() => window.showPrompts([window.questions[0]]))
  await answer(inspector).fill('Obsolete answer')
  await button(inspector, 'Stop').click()
  for (const view of [card, inspector]) {
    const send = button(view, 'Send answer')
    assert.ok(await send.isHidden() || await send.isDisabled())
  }
  await page.evaluate(() => {
    window.progress({ nodeId: 'layout', status: 'stopped' }, 'Home')
    window.ended('Home', 'Home')
  })
  await button(inspector, 'Retry node').click()
  await button(page, 'Build layout running').click()
  assert.equal(await answer(card).count(), 0)
  assert.equal(await message(inspector).inputValue(), '')
  await message(inspector).fill('Check the margins')
  await message(inspector).press('Enter')
  assert.deepEqual(await page.evaluate(() => window.guidance), [])
  await page.evaluate(() => window.ready({ canvasId: 'Home', nodeId: 'layout' }, 'retry-turn'))
  await button(inspector, 'Steer agent').click()
  assert.deepEqual(await page.evaluate(() => window.guidance), [{ id: 'retry-turn', text: 'Check the margins' }])
  assert.deepEqual(await page.evaluate(() => window.replies), [])
  await page.evaluate(() => window.finish())
})

test('a new attempt on a running node cannot steer the previous attempt', async t => {
  const { page, inspector } = await openWorkspace(t)
  await page.evaluate(() => {
    window.usage({ nodeId: 'layout', attemptId: 'Home', status: 'completed' }, 'Home')
    window.usage({ nodeId: 'layout', attemptId: 'review', status: 'running' }, 'Home')
  })
  await message(inspector).fill('Review the spacing')
  await message(inspector).press('Enter')
  assert.deepEqual(await page.evaluate(() => window.guidance), [])
  await page.evaluate(() => window.ready({ canvasId: 'Home', nodeId: 'layout' }, 'review-turn'))
  await button(inspector, 'Steer agent').click()
  assert.deepEqual(await page.evaluate(() => window.guidance), [{ id: 'review-turn', text: 'Review the spacing' }])
})

async function openChat(t) {
  const { page, inspector } = await openWorkspace(t)
  await page.evaluate(() => {
    window.graphit.sendChat = chatId => {
      window.chatUsage = (attemptId, status) => window.chatProgress({
        kind: 'usage', attempt: { nodeId: chatId, attemptId, status },
      }, chatId)
      window.chatUsage('chat', 'running')
      window.ready({ chatId }, 'first-chat-turn')
      window.ask = () => window.showPrompts([
        window.questions[0], { chatId, id: 3, attemptId: 'chat', prompt: window.questions[0].prompt },
      ])
      window.next = () => {
        window.chatUsage('chat', 'completed')
        window.chatUsage('follow-up', 'running')
        window.ask()
      }
      window.enable = () => window.ready({ chatId }, 'next-chat-turn')
      return new Promise(resolve => { window.finish = resolve })
    }
  })
  const launch = button(page, 'Quick Chat for Website')
  const restore = button(page, 'Chat for Website')
  const chat = page.getByRole('region', { name: 'Quick Chat for Website' })
  await launch.click()
  return { page, inspector, chat, launch, restore }
}

test('a stale Quick Chat request leaves the current node waiting and the new chat turn unblocked', async t => {
  const { page, inspector, chat, launch, restore } = await openChat(t)
  await message(chat).fill('Check the menu')
  await message(chat).press('Enter')
  await button(chat, 'Steer agent').waitFor()
  await page.evaluate(() => window.ask())
  await answer(chat).fill('Beside the menu')
  for (const entry of [launch, restore]) assert.equal(await entry.getAttribute('aria-description'), 'Waiting for input')
  await answer(chat).press('Enter')
  await button(chat, 'Minimize chat').click()
  await answer(inspector).fill('Next to the heading')
  await page.evaluate(() => { window.next(); window.reject() })
  await restore.click()
  for (const entry of [launch, restore]) assert.equal(await entry.getAttribute('aria-description'), null)
  assert.equal(await answer(chat).count(), 0)
  assert.equal(await chat.getByRole('alert').count(), 0)
  await message(chat).fill('Check links')
  await message(chat).press('Enter')
  assert.deepEqual(await page.evaluate(() => window.guidance), [])
  await page.evaluate(() => window.enable())
  await button(chat, 'Steer agent').click()
  assert.deepEqual(await page.evaluate(() => window.guidance), [{ id: 'next-chat-turn', text: 'Check links' }])
  await button(chat, 'Minimize chat').click()
  assert.equal(await answer(inspector).inputValue(), 'Next to the heading')
  await answer(inspector).press('Enter')
  assert.deepEqual(await page.evaluate(() => window.replies), [
    { id: 3, attemptId: 'chat', response: { action: 'send', values: { position: 'Beside the menu' } }, pins: undefined },
    { id: 1, attemptId: 'Home', response: { action: 'send', values: { position: 'Next to the heading' } }, pins: undefined },
  ])
})

test('Quick Chat preserves unsent text and a pending answer when delivery or Stop fails', async t => {
  const { page, chat } = await openChat(t)
  await page.evaluate(() => {
    const send = window.graphit.sendChat
    window.graphit.sendChat = async () => {
      window.graphit.sendChat = send
      throw new Error('Offline')
    }
    window.graphit.closeChat = () => new Promise((_, reject) => {
      window.refuseStop = () => reject(new Error('Could not close chat'))
    })
  })
  await message(chat).fill('Review the header')
  await message(chat).press('Enter')
  await chat.getByText(/Offline/).waitFor()
  assert.equal(await message(chat).inputValue(), 'Review the header')
  await message(chat).press('Enter')
  await button(chat, 'Steer agent').waitFor()
  await page.evaluate(() => window.ask())
  await answer(chat).fill('Above the header')
  await button(chat, 'Stop').click()
  assert.ok(await button(chat, 'Send answer').isDisabled())
  await answer(chat).press('Enter')
  await page.evaluate(() => window.refuseStop())
  await page.getByText(/Could not close chat/).waitFor()
  assert.ok(await chat.isVisible())
  assert.equal(await answer(chat).inputValue(), 'Above the header')
  assert.ok(await button(chat, 'Send answer').isEnabled())
  assert.deepEqual(await page.evaluate(() => window.replies), [])
})
