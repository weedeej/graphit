// After npm run build, run node tests/canvas-proposals.test.mjs [path/to/Graphit.exe].
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

// Stand in for Codex on stdio, using only tools advertised by Graphit for this thread.
async function appServer() {
  const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid)
  const tool = 'graphit_propose_canvas'
  let available
  for await (const line of input) {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'thread/start') {
      available = params.dynamicTools?.some(spec => spec.name === tool)
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      const turnId = 'turn'
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      let output = 'Done'
      if (params.input[0].text.includes('Propose a canvas')) {
        const title = params.outputSchema ? 'Press release' : 'News brief'
        const proposal = {
          title,
          nodes: [
            { id: 'draft', title: 'Draft', instruction: 'Write a draft.' },
            { id: 'review', title: 'Proofread', instruction: 'Check spelling.' },
            { id: 'archive', title: 'Archive', instruction: 'File a copy.' },
          ],
          edges: [{ source: 'draft', target: 'review' }, { source: 'draft', target: 'archive' }],
        }
        if (!available) throw new Error('Missing proposal tool')
        send({ id: 'proposal', method: 'item/tool/call', params: {
          threadId, turnId, callId: 'proposal', tool, arguments: proposal,
        } })
        const { result } = JSON.parse((await input.next()).value)
        output = result.success ? 'Proposed ' + title : result.contentItems[0].text
      }
      const text = params.outputSchema ? JSON.stringify({ status: 'completed', output, additions: [] }) : output
      const item = { id: 'answer', type: 'agentMessage', phase: 'final_answer', text }
      send({ method: 'item/completed', params: { threadId, turnId, item } })
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    } else send({ id, result: {} })
  }
}

test('Quick Chat and nodes propose separate canvases that stay pending until developer review', async t => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-proposals-')))
  t.after(() => rmSync(profile, { recursive: true, force: true, maxRetries: 10 }))
  const workspace = join(profile, 'Newsroom')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'app-server'), '(' + appServer.toString() + ')()')
  writeFileSync(join(profile, 'workspace.json'), JSON.stringify({ workspace }))
  writeFileSync(join(profile, 'graph.json'), JSON.stringify({
    title: 'Planning', edges: [],
    nodes: [{ id: 'plan', title: 'Plan', instruction: 'Propose a canvas for publishing.', x: 0, y: 0 }],
  }))

  async function session(check) {
    const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
    delete env.ELECTRON_RUN_AS_NODE
    const executablePath = process.argv[2] && resolve(process.argv[2])
    const app = await _electron.launch({
      cwd: fileURLToPath(new URL('..', import.meta.url)), env, executablePath,
      args: [...(executablePath ? [] : ['.']), '--user-data-dir=' + profile],
    })
    try {
      assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
      const page = await app.firstWindow()
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      const button = name => page.getByRole('button', { name, exact: true })
      const tab = (name, selected) => page.getByRole('tab', { name, exact: true, selected })
      const pending = name => tab(name).getByText('Pending', { exact: true })
      const pulse = (name, expected) => t.waitFor(async () => {
        const pulsing = await button(name).evaluate(card => card.getAnimations({ subtree: true })
          .some(animation => animation.playState === 'running' && animation.effect.getComputedTiming().iterations > 1))
        assert.equal(pulsing, expected, name)
      })
      await tab('Planning').waitFor()
      await check({ page, button, tab, pending, pulse })
    } finally {
      await app.close()
    }
  }

  await session(async ({ page, button, tab, pending, pulse }) => {
    await button('Run').click()
    await page.getByRole('button', { name: /1 \/ 1/ }).waitFor()
    await pending('Press release').waitFor()
    if (!await button('Quick Chat for Newsroom').isVisible()) await button('Show sidebar').click()
    await button('Quick Chat for Newsroom').click()
    const chat = page.getByRole('region', { name: 'Quick Chat for Newsroom' })
    const input = chat.getByRole('textbox', { name: 'Message' })
    await input.fill('Propose a canvas for a news brief.')
    await input.press('Enter')
    await chat.getByRole('log').getByText('Proposed News brief').waitFor()
    await pending('News brief').waitFor()
    assert.ok(await tab('Planning', true).isVisible())
    await button('Close chat').click()
    await button('News brief').getByText('Pending').waitFor()
    await button('News brief').click()
    await button('Accept canvas').waitFor()
    assert.ok(!await button('Run').isVisible())
    // A renderer cannot turn a pending proposal into a runnable graph by omitting the flags.
    await assert.rejects(page.evaluate(async () => {
      const { canvases } = await window.graphit.load()
      const { id, graph } = canvases.find(doc => doc.graph.title === 'News brief')
      const nodes = graph.nodes.map(({ pending, ...node }) => node)
      await window.graphit.run({ ...graph, nodes }, id, 'run')
    }), /pending|review|approv/i)
    await button('Archive').hover()
    await pulse('Archive', true)
    await button('Archive').click()
    await button('Reject node').click()
    await button('Archive').getByLabel('Rejected').waitFor()
    await pulse('Archive', false)
    await button('Draft').click()
    await button('Accept node').click()
    await pulse('Draft', false)
    await page.getByLabel('Instructions', { exact: true }).fill('Write the revised draft.')
    await pulse('Proofread', true)
    assert.ok(await pending('News brief').isVisible())
    assert.ok(!await button('Run').isVisible())
    await tab('Press release').click()
    await button('Reject canvas').click()
    await button('Run').waitFor()
    assert.ok(await button('Run').isDisabled())
    assert.ok(!await pending('Press release').isVisible())
    for (const name of ['Draft', 'Proofread', 'Archive']) {
      await button(name).getByLabel('Rejected').waitFor()
      await pulse(name, false)
    }
  })

  await session(async ({ page, button, tab, pending, pulse }) => {
    await pending('News brief').waitFor()
    await tab('Press release', true).waitFor()
    assert.ok(await button('Run').isDisabled())
    await tab('News brief').click()
    await button('Archive').getByLabel('Rejected').waitFor()
    await button('Draft').getByText('Write the revised draft.').waitFor()
    await pulse('Draft', false)
    await pulse('Proofread', true)
    // Run takes over the same spot between clicks. The gesture must only accept.
    await button('Accept canvas').dblclick({ delay: 90 })
    await button('Run').waitFor()
    assert.ok(!await pending('News brief').isVisible())
    await pulse('Proofread', false)
    const { canvases } = await page.evaluate(() => window.graphit.load())
    // Check saved progress as even a fast unintended run could already show Run again.
    const progress = title => canvases.find(doc => doc.graph.title === title).progress
    assert.deepEqual(progress('News brief'), [], 'Double-clicking Accept canvas must not start a run')
    assert.deepEqual(progress('Press release'), [], 'Rejecting a canvas must not start a run')
    await button('Proofread').click()
    assert.ok(await page.getByLabel('Instructions', { exact: true }).isEditable())
    await button('Run').click()
    await page.getByRole('button', { name: /2 \/ 2/ }).waitFor()
    await button('Run').waitFor()
    await button('Archive').getByLabel('Rejected').waitFor()
    await button('Archive').click()
    await button('Accept node').click()
    await button('Archive').getByLabel('Ready').waitFor()
    await button('Run').click()
    await page.getByRole('button', { name: /3 \/ 3/ }).waitFor()
  })
})
