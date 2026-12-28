// Run node tests/external-mcp-canvas-desktop.test.mjs against dist or GRAPHIT_TEST_DIST.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { _electron } from 'playwright-core'

// Hold the first task for guidance. The child can only return the requested
// wording if the worker received it and Graphit passed its output downstream.
function appServer() {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid), turnId = 'turn'
  const event = (method, data) => send({ method, params: { threadId, turnId, ...data } })
  function finish(output) {
    const text = JSON.stringify({ status: 'completed', output, additions: [] })
    event('item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text } })
    event('turn/completed', { turn: { id: turnId, status: 'completed' } })
  }
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    if (method === 'turn/steer') {
      send({ id, result: { turnId } })
      return finish(params.input[0].text.split('\n').at(-1))
    }
    if (method !== 'turn/start') return send({ id, result: {} })
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    const { currentNode, upstream } = JSON.parse(params.input[0].text)
    if (currentNode.title === 'Publish') return finish('Published ' + upstream[0].output)
    event('item/completed', { item: { id: 'note', type: 'agentMessage', phase: 'commentary', text: 'Ready for wording' } })
  })
}

test('a scoped client edits and reverses a canvas, reconnects during a run and steers the desktop result', async t => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-canvas-desktop-')))
  t.after(() => rmSync(profile, { recursive: true, force: true, maxRetries: 10 }))
  const workspace = join(profile, 'Website')
  mkdirSync(workspace)
  writeFileSync(join(profile, 'workspace.json'), JSON.stringify({ workspace }))
  writeFileSync(join(workspace, 'app-server'), '(' + appServer.toString() + ')()')
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  const entry = resolve(env.GRAPHIT_TEST_DIST || 'dist', 'main.cjs')
  const app = await _electron.launch({ env, args: [entry, '--user-data-dir=' + profile] })
  let client
  try {
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    const page = await app.firstWindow()
    const button = name => page.getByRole('button', { name, exact: true })
    await button('Settings').waitFor()
    assert.equal(await page.getByRole('tab').count(), 0)
    await button('Settings').click()
    await button('MCP Server').click()
    const url = new URL(await page.getByRole('textbox', { name: 'server URL' }).first().inputValue())
    assert.equal(url.hostname, '127.0.0.1')
    await button('Create key').click()
    await page.getByRole('checkbox', { name: 'Website', exact: true }).check()
    await button('Create key').click()
    const token = await page.getByRole('textbox', { name: 'authorization key' }).inputValue()
    await button('Done').click()
    await button('Close settings').click()

    async function connect() {
      client = new Client({ name: 'canvas-desktop', version: 'test' })
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      }))
      const { tools } = await client.listTools()
      assert.ok(!tools.some(tool => tool.name === 'graphit_delete_provider'))
      return async (name, args = {}) => {
        assert.ok(tools.some(tool => tool.name === name), name)
        const result = await client.callTool({ name, arguments: args })
        assert.ok(!result.isError, name + ' ' + JSON.stringify(result.content))
        return result.structuredContent
      }
    }
    const call = await connect()
    const { projects, connectionId } = await call('graphit_list_projects')
    assert.deepEqual(projects.map(project => project.folder), [workspace])
    const [{ projectId }] = projects
    const { canvas } = await call('graphit_create_canvas', { projectId })
    await page.getByRole('tab', { selected: true }).waitFor()
    const target = { projectId, canvasId: canvas.canvasId }
    const draft = { ...target, nodeId: canvas.graph.startId }
    await call('graphit_edit_node', { ...draft, title: 'Draft', instruction: 'Prepare a headline.' })
    const { nodeId } = await call('graphit_add_node', {
      ...target, title: 'Publish', instruction: 'Publish the headline.', x: 414, y: 0,
      port: { id: draft.nodeId, outgoing: true },
    })
    const child = page.getByRole('heading', { name: 'Publish', exact: true })
    await child.waitFor()
    await call('graphit_undo_graph', target)
    await child.waitFor({ state: 'detached' })
    await call('graphit_redo_graph', target)
    await child.waitFor()
    assert.deepEqual((await call('graphit_plan_run', target)).run.scheduled, [draft.nodeId, nodeId])

    const { runId, dispatchId } = await call('graphit_start_run', { ...target, requestId: 'publish' })
    const dispatch = { ...target, runId, dispatchId }
    const activity = page.getByRole('complementary', { name: 'Activity' }).getByRole('log')
    await activity.getByText('Ready for wording', { exact: true }).waitFor()
    const live = await call('graphit_follow_run', { ...dispatch, afterRevision: 0 })
    assert.equal(live.status, 'running')
    assert.ok(live.activity.some(entry => entry.text === 'Ready for wording'))
    await client.close()
    const resumed = await connect()
    const { steerId } = await resumed('graphit_get_live_turn', draft)
    const message = 'Welcome back'
    assert.equal((await resumed('graphit_steer', { ...draft, steerId, message })).delivered, true)
    await activity.getByText('You steered via MCP ' + connectionId, { exact: true }).waitFor()
    await activity.getByText(message, { exact: true }).waitFor()
    const changed = await resumed('graphit_follow_run', { ...dispatch, afterRevision: live.revision })
    assert.ok(changed.revision > live.revision)
    assert.equal((await resumed('graphit_wait_run', dispatch)).status, 'completed')
    const result = await resumed('graphit_get_result', { ...target, nodeId })
    assert.equal(result.output, 'Published ' + message)
    await activity.getByRole('button', { name: 'Show Publish' }).click()
    await page.getByRole('complementary', { name: 'Node' }).getByText(result.output, { exact: true }).waitFor()
  } finally {
    await client?.close()
    await app.close()
  }
})
