// node_modules/.bin/esbuild tests/codex-capabilities.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { runGraph } from '../src/runner'
import type { Graph, Progress } from '../src/shared'

const graph: Graph = {
  title: 'Tools',
  nodes: [{ id: 'check', title: 'Check', instruction: 'Check access.', x: 0, y: 0 }],
  edges: [],
}
const threadId = 'root'
const workspace = process.cwd()
const config = {
  plugins: { helper: { enabled: true } }, mcp_servers: { docs: { enabled: true } },
  features: { browser_use: true, computer_use: true, hooks: true, image_generation: false },
  web_search: 'live', developer_instructions: 'Use the project documentation.',
}

// Simulate a configured provider that works without a ChatGPT account.
function appServer(t: TestContext, sandbox: object, requests: object[] = []) {
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  t.after(() => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })
  const overrides: unknown[] = []
  const responses: Record<string, unknown> = {}
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
  function finish() {
    const text = JSON.stringify({ status: 'completed', output: 'Checked', additions: [] })
    send({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text } } })
    send({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } })
  }
  t.mock.method(childProcess, 'spawn', (_exe: string, args: string[]) => {
    overrides.push(...args.filter(arg => /^(--enable|--disable|--config|-c)(=|$)/.test(arg)))
    stdin.on('data', chunk => {
      const { id, method, params, result, error } = JSON.parse(chunk.toString())
      if (id === undefined) return
      if (!method) {
        responses[id] = error ?? result
        if (Object.keys(responses).length === requests.length) finish()
        return
      }
      if (method === 'thread/start' || method === 'turn/start') {
        for (const key of ['sandbox', 'sandboxPolicy', 'permissions', 'approvalPolicy', 'approvalsReviewer',
          'disabledPluginIds', 'developerInstructions', 'baseInstructions', 'runtimeWorkspaceRoots', 'useSearchMcp',
          'model', 'modelProvider', 'effort', 'environments']) {
          if (params[key] != null) overrides.push({ [key]: params[key] })
        }
        if (params.config) overrides.push(...Object.entries(params.config))
      }
      const replies: Record<string, object> = {
        'account/read': { account: null },
        'config/read': { config },
        'thread/start': { thread: { id: threadId }, cwd: workspace, sandbox, approvalPolicy: 'on-request' },
      }
      send({ id, result: replies[method] ?? {} })
      if (method === 'turn/start') {
        if (requests.length) requests.forEach(send)
        else finish()
      }
    })
    return Object.assign(new EventEmitter(), {
      stdin, stdout, stderr: new PassThrough(), exitCode: null, kill: () => stdout.end(),
    })
  })
  return { send, finish, responses, overrides }
}

for (const sandbox of [
  { type: 'dangerFullAccess' },
  { type: 'readOnly', networkAccess: false },
  { type: 'workspaceWrite', networkAccess: true, writableRoots: [workspace] },
]) {
  test('keeps provider settings with ' + sandbox.type, async t => {
    const { overrides } = appServer(t, sandbox)
    const events: Progress[] = []
    await runGraph(graph, workspace, event => events.push(event), new AbortController().signal,
      async () => assert.fail('Unexpected Codex request'))
    assert.deepEqual(overrides, [])
    assert.equal(events.at(-1)?.status, 'completed', events.at(-1)?.output)
  })
}

test('returns user decisions for both worker and root requests without granting file access silently', async t => {
  const permissions = { fileSystem: { read: null, write: [workspace] }, network: { enabled: true } }
  const { responses } = appServer(t, { type: 'readOnly' }, [
    { id: 'files', method: 'item/permissions/requestApproval', params: { threadId, permissions } },
    { id: 'command', method: 'item/commandExecution/requestApproval', params: { threadId: 'worker', command: 'git status' } },
  ])
  const events: Progress[] = []
  await runGraph(graph, workspace, event => events.push(event), new AbortController().signal, async (method, params) => {
    if (method === 'item/permissions/requestApproval') {
      assert.deepEqual(params.permissions, permissions)
      return { permissions: {}, scope: 'turn' }
    }
    assert.equal(method, 'item/commandExecution/requestApproval')
    assert.equal(params.command, 'git status')
    return { decision: 'accept' }
  })
  assert.deepEqual(responses, { files: { permissions: {}, scope: 'turn' }, command: { decision: 'accept' } })
  assert.equal(events.at(-1)?.status, 'completed')
})

for (const stopped of [false, true]) {
  test(stopped ? 'Stop closes a pending request' : 'Codex can withdraw a pending request', async t => {
    const { send, finish, responses } = appServer(t, { type: 'readOnly' }, [
      { id: 'ask', method: 'item/tool/requestUserInput', params: { threadId, questions: [] } },
    ])
    const controller = new AbortController()
    const events: Progress[] = []
    let dismissed = false
    await runGraph(graph, workspace, event => events.push(event), controller.signal, async (_method, _params, signal) => {
      return new Promise(resolve => {
        signal.addEventListener('abort', () => {
          dismissed = true
          resolve({ answers: {} })
          if (!stopped) finish()
        }, { once: true })
        if (stopped) controller.abort()
        else send({ method: 'serverRequest/resolved', params: { threadId, requestId: 'ask' } })
      })
    })
    assert.ok(dismissed)
    assert.deepEqual(responses, {})
    assert.equal(events.at(-1)?.status, stopped ? 'stopped' : 'completed')
  })
}
