// Run node tests/subagent-row.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { lifecycle, openCanvas } from './subagent-canvas.mjs'

const agent = (...args) => lifecycle('Review', 'draft', ...args)

async function review(t, activity) {
  const { page } = await openCanvas(t, {
    graph: {
      title: 'Release', nodes: [{ id: 'Review', title: 'Review', instruction: 'Check the draft.', x: 0, y: 0 }], edges: [],
    },
    run: { mode: 'run', status: 'running', dispatchId: 'run' },
    progress: [{ nodeId: 'Review', status: 'running' }],
    usageAttempts: [{ nodeId: 'Review', attemptId: 'draft', status: 'running' }],
    activity,
  })
  const row = page.getByRole('group', { name: 'Review subagents' })
  const button = name => row.getByRole('button', { name, exact: true })
  const send = entry => page.evaluate(item => window.activity(item), entry)
  return { page, row, button, send }
}

test('a streaming robot returns to its current execution badge and stays selected through a rename', async t => {
  const { row, button, send } = await review(t, [
    agent('writer', 'Ada', 'running'), agent('reviewer', 'Ada', 'running', true),
    { nodeId: 'Review', attemptId: 'draft', id: 'run:draft:note', kind: 'commentary',
      text: 'Subagent Ada · Checking the links.', subagent: { id: 'writer', name: 'Ada', state: 'running', streaming: true } },
  ])
  const peers = button('Ada, In progress')
  await peers.first().getByLabel('In progress').waitFor()
  await peers.last().getByLabel('Streaming').waitFor()
  assert.equal(await row.getByRole('button').count(), 2)
  await peers.last().click()

  await send(agent('reviewer', 'Links', 'running'))
  const paused = button('Links, In progress')
  await paused.getByLabel('In progress').waitFor()
  assert.equal(await paused.getByLabel('Streaming').count(), 0)
  assert.equal(await paused.getAttribute('aria-pressed'), 'true')
  assert.equal(await peers.getAttribute('aria-pressed'), 'false')
  await send(agent('reviewer', 'Links', 'running', true))
  await paused.getByLabel('Streaming').waitFor()
  for (const [state, label] of [['waiting', 'Waiting for input'], ['blocked', 'Blocked'], ['completed', 'Completed']]) {
    await send(agent('reviewer', 'Links', state))
    const robot = button('Links, ' + label)
    await robot.getByLabel(label).waitFor()
    assert.equal(await robot.getByLabel('Streaming').count(), 0)
    assert.equal(await robot.getAttribute('aria-pressed'), 'true')
  }
})

test('only the current attempt’s workers remain visible when the parent fails', async t => {
  const { page, row, button, send } = await review(t, [
    lifecycle('Review', 'previous', 'writer', 'Old', 'completed', false, 'older'),
    { nodeId: 'Review', attemptId: 'draft', id: 'run:draft:parent', kind: 'tool', text: 'Subagent Parent · Started' },
    { nodeId: 'Review', attemptId: 'draft', id: 'run:draft:orphan', kind: 'commentary',
      text: 'Checking the links.', subagent: { id: 'missing', name: 'Missing', state: 'running' } },
    agent('writer', 'Guide', 'failed'),
  ])
  await button('Guide, Failed').getByLabel('Failed').waitFor()
  assert.equal(await row.getByRole('button').count(), 1)
  await send(agent('reviewer', 'Links', 'stopped'))
  await page.evaluate(() => window.progress({ nodeId: 'Review', status: 'failed' }))
  await page.getByRole('article').getByLabel('Failed').waitFor()
  await button('Links, Stopped').getByLabel('Stopped').waitFor()
  assert.ok(await button('Guide, Failed').isVisible())
  assert.equal(await row.getByRole('button').count(), 2)
})

test('overflow counts hidden workers and surfaces only their highest-priority alert', async t => {
  const workers = Array.from({ length: 11 }, (_, index) => agent(String(index), 'Reader ' + index, 'running'))
  const { row, button, send } = await review(t, [agent('writer', 'Guide', 'failed'), ...workers])
  const more = button('Show all Review subagents')
  await more.waitFor()
  const visible = await row.getByRole('button').count() - 1
  const count = '+' + (workers.length + 1 - visible)
  assert.equal(await more.innerText(), count)
  assert.ok(await button('Guide, Failed').isVisible())
  assert.equal(await more.getAttribute('aria-description'), null)

  for (const [offset, state, label] of [[1, 'blocked', 'Blocked'], [2, 'waiting', 'Waiting for input'], [3, 'failed', 'Failed']]) {
    const { id, name } = workers.at(-offset).subagent
    await send(agent(id, name, state))
    await more.getByLabel(label).waitFor()
    assert.equal(await more.getAttribute('aria-description'), label)
    assert.equal(await more.innerText(), count)
  }
})
