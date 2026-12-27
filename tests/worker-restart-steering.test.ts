// node_modules/.bin/esbuild tests/worker-restart-steering.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createChat } from '../src/codex'
import type { RunState } from '../src/run-state'
import { runTask } from '../src/runner'
import type { Step } from '../src/shared'
import { appRestartGuidance, appRestartSignal } from '../src/worker-restart'

const task: Step = { id: 'guide', title: 'Review', instruction: 'Review the guide.', x: 0, y: 0 }
const request = 'Restart Graphit and continue.'
const conditional = 'If the build fails, restart Graphit and continue.'
const ready = 'graphit_app_restart_ready'

test('only a checked saved task can issue a manual worker request, even on resume', () => {
  const run: RunState = {
    id: 'run', dispatchId: 'resume', canvasId: 'canvas', projectId: 'project', folder: process.cwd(),
    graph: { title: 'Guide', nodes: [task], edges: [] }, status: 'running', mode: 'resume',
    nodes: [{ nodeId: task.id, parents: [], status: 'running', attemptIds: ['previous', 'current'] }],
    preferences: [], pendingDecisions: [],
  }
  const checked = { ...task, restartApp: true }
  assert.equal(appRestartSignal(checked, run), undefined)
  run.graph.nodes = [checked]
  assert.deepEqual(appRestartSignal(checked, run), { nodeId: task.id, source: 'manual', state: 'requested' })
  for (const state of ['pending', 'consumed'] as const) {
    const record = {
      canvasId: run.canvasId, runId: run.id, nodeId: task.id, source: 'manual' as const, state,
      dispatchId: state === 'pending' ? run.dispatchId : 'initial',
      attemptId: state === 'pending' ? 'current' : 'previous',
    }
    const signal = appRestartSignal(task, { ...run, appRestarts: [record] })
    assert.deepEqual(signal, record)
    const guidance = appRestartGuidance(signal)
    assert.ok(guidance.includes(state) && guidance.includes(record.attemptId))
    assert.doesNotMatch(guidance, /graphit_app_restart_ready/)
  }
})

test('retained Quick Chat ignores steering and expires the checked request on the next message', async t => {
  const workspace = process.cwd()
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  t.after(() => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })

  const inputs: string[] = []
  const replies: boolean[] = []
  let steer: (text: string) => Promise<void>
  let actions: (string | boolean)[]
  t.mock.method(childProcess, 'spawn', () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
    const threadId = 'chat'
    let turnId: string
    // Strings steer the worker. A boolean simulates current or legacy tool arguments.
    async function next(): Promise<void> {
      const action = actions.shift()
      if (typeof action === 'string') {
        await steer(action)
        return next()
      }
      if (typeof action === 'boolean') {
        send({ id: 'report-' + replies.length, method: 'item/tool/call',
          params: { threadId, turnId, tool: ready, arguments: action ? { conditionMet: true } : {} } })
        return
      }
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: 'Done' } } })
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    }
    stdin.on('data', chunk => {
      const { id, method, params, result } = JSON.parse(chunk.toString())
      if (id === undefined) return
      if (!method) {
        replies.push(result.success)
        return next()
      }
      if (method === 'thread/start') {
        assert.ok(params.dynamicTools.some(({ name }: { name: string }) => name === ready))
        return send({ id, result: { thread: { id: threadId }, cwd: workspace } })
      }
      if (method === 'turn/steer') return send({ id, result: { turnId } })
      if (method !== 'turn/start') return send({ id, result: {} })
      inputs.push(params.input.map(({ text }: { text: string }) => text).join('\n'))
      turnId = String(inputs.length)
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      // Let the client receive the new turn before sending user steering.
      setImmediate(next)
    })
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough() })
  })
  const respond = async () => assert.fail('Unexpected Codex request')
  const session = createChat(workspace, t.signal, respond)
  t.after(() => session.close())
  async function chat(node: Step, script: (string | boolean)[]) {
    actions = script
    replies.length = 0
    const event = await runTask({
      node, workspace, prompt: node.instruction, signal: t.signal, respond, chat: () => session,
      live: {
        onSteer(send) {
          steer = send
          return () => {}
        },
      },
    })
    assert.equal(event.status, 'completed', event.output)
  }
  await chat({ ...task, restartApp: true }, [
    'Do not restart Graphit.', false, false, conditional, false, true,
  ])
  assert.match(inputs[0], /"source":"manual"/)
  assert.ok(inputs[0].includes(ready + '({})'))
  assert.deepEqual(replies, [true, false, false, false])
  await chat(task, [request, false, conditional, true])
  assert.match(inputs[1], /expired/)
  assert.doesNotMatch(inputs[1], /graphit_app_restart_ready/)
  assert.deepEqual(replies, [false, false])
  await chat({ ...task, restartApp: true }, [false])
  assert.match(inputs[2], /"state":"requested"/)
  assert.deepEqual(replies, [true])
})
