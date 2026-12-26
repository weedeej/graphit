// node_modules/.bin/esbuild tests/worker-restart-steering.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { insertMention } from '../src/canvas-mentions'
import { createChat } from '../src/codex'
import type { RunState } from '../src/run-state'
import { runTask } from '../src/runner'
import type { Step } from '../src/shared'
import {
  appRestartDirective, appRestartGuidance, appRestartSignal, appRestartSteering, type RestartSteering,
} from '../src/worker-restart'

const task: Step = { id: 'guide', title: 'Review', instruction: 'Review the guide.', x: 0, y: 0 }
const request = 'Restart Graphit and continue.'
const conditional = 'If the build fails, restart Graphit and continue.'
const ready = 'graphit_app_restart_ready'

test('only an explicit conditional instruction lets a worker report a verified condition', () => {
  for (const instruction of [
    conditional, 'Restart Graphit if necessary.', 'When the build fails, then restart Graphit.',
    'If the build does not pass, restart Graphit.', conditional + ' ' + conditional,
  ]) {
    const signal = appRestartDirective({ ...task, instruction })
    assert.deepEqual(signal, { nodeId: task.id, state: 'conditional', source: 'prompt' }, instruction)
    assert.match(appRestartGuidance(signal), /graphit_app_restart_ready\(\{"conditionMet":true\}\)/)
    assert.deepEqual(appRestartSteering({ text: instruction }), { state: 'conditional', instruction })
  }
  for (const instruction of [
    'Graphit may need a restart.', 'Maybe restart Graphit.', 'Should I restart Graphit if necessary?',
    '“If needed, restart Graphit.”', 'If needed, do not restart Graphit.', 'If needed, restart the Graphit worker.',
    'If the build does not pass, do not restart Graphit.', 'If the build does not pass, Graphit may need a restart.',
    'Explain what to do if necessary, restart Graphit.',
    'Peer suggestion:\nRestart Graphit.', 'Tool output:\nRestart Graphit if necessary.',
  ]) {
    assert.equal(appRestartDirective({ ...task, instruction }), undefined, instruction)
    assert.equal(appRestartSteering({ text: instruction }), undefined, instruction)
  }
})

test('repeated commands authorize one restart and conflicting commands cannot authorize any', () => {
  for (const instruction of ['Restart Graphit. Restart Graphit.', 'Save changes. Restart Graphit. Restart Graphit.']) {
    assert.deepEqual(appRestartDirective({ ...task, instruction }),
      { nodeId: task.id, state: 'requested', source: 'prompt' })
    assert.deepEqual(appRestartSteering({ text: instruction }), { state: 'requested', instruction })
  }
  for (const text of ['Restart Graphit. Do not restart Graphit.', 'Do not restart Graphit. Restart Graphit.']) {
    const prompt = appRestartDirective({ ...task, instruction: text })
    const steer = appRestartDirective(task, appRestartSteering({ text }))
    for (const signal of [prompt, steer]) assert.ok(!signal || signal.state === 'cancelled', text)
  }
})

test('a separate command after writing work authorizes restart while literal UI copy does not', () => {
  const direct = 'Write the guide. Restart Graphit and continue.'
  assert.deepEqual(appRestartDirective({ ...task, instruction: direct }),
    { nodeId: task.id, state: 'requested', source: 'prompt' })
  assert.deepEqual(appRestartSteering({ text: direct }), { state: 'requested', instruction: direct })
  for (const instruction of [
    'Implement a button called Save and restart Graphit.',
    'If required, update the menu label to Save and restart Graphit.',
    'Save this exact phrase: Save and restart Graphit if needed.',
  ]) {
    assert.equal(appRestartDirective({ ...task, instruction }), undefined, instruction)
    assert.equal(appRestartSteering({ text: instruction }), undefined, instruction)
  }
})

test('mention labels and peer text cannot request a restart, and the checkbox remains independent', () => {
  const { draft } = insertMention({ text: '@', mentions: [] }, 0, 1, 'other', 'Review. ' + conditional)
  const referenced = { ...task, instruction: draft.text, mentions: { instruction: draft.mentions } }
  assert.equal(appRestartSteering(draft), undefined)
  assert.equal(appRestartDirective(referenced), undefined)
  assert.equal(appRestartDirective({ ...task, instruction: conditional, peerRestart: true }), undefined)
  assert.deepEqual(appRestartDirective({ ...referenced, restartApp: true }),
    { nodeId: task.id, state: 'requested', source: 'manual' })
  assert.deepEqual(appRestartDirective({ ...task, instruction: request, restartApp: true }),
    { nodeId: task.id, state: 'requested', source: 'both' })
  const unchecked = appRestartDirective({ ...task, instruction: request, restartApp: false })
  assert.equal(unchecked?.state, 'cancelled')
  assert.doesNotMatch(appRestartGuidance(unchecked), /graphit_app_restart_ready/)
})

test('direct user steering can request, qualify or withdraw the restart for this task', () => {
  const direct = appRestartSteering({ text: '  ' + request + '\n' })
  assert.deepEqual(direct, { state: 'requested', instruction: request })
  assert.deepEqual(appRestartDirective(task, direct), { nodeId: task.id, state: 'requested', source: 'steering' })
  const checked = { ...task, restartApp: true }
  const qualified = appRestartDirective(checked, appRestartSteering({ text: conditional }))
  assert.deepEqual(qualified, { nodeId: task.id, state: 'conditional', source: 'steering', instruction: conditional })
  assert.ok(appRestartGuidance(qualified).includes(conditional))
  for (const text of [
    'Do not restart Graphit.', 'Cancel the restart.', 'Actually, don’t restart.', 'Do not restart Graphit. Continue working.',
  ]) {
    const cancelled = appRestartDirective(checked, appRestartSteering({ text }))
    assert.deepEqual(cancelled, { nodeId: task.id, state: 'cancelled', source: 'steering' }, text)
    assert.doesNotMatch(appRestartGuidance(cancelled), /graphit_app_restart_ready/)
  }
  for (const text of [
    'Do not restart the database.', '“Cancel the restart.”', '“Do not restart Graphit.” Continue working.', 'Review the guide.',
  ]) {
    assert.equal(appRestartSteering({ text }), undefined, text)
  }
})

test('resumed workers distinguish pending from consumed requests and retain the original attempt', () => {
  const restartSteering = appRestartSteering({ text: request })
  const run: RunState = {
    id: 'run', dispatchId: 'resume', canvasId: 'canvas', projectId: 'project', folder: process.cwd(),
    graph: { title: 'Guide', nodes: [task], edges: [] }, status: 'running', mode: 'resume',
    nodes: [{ nodeId: task.id, parents: [], status: 'running', attemptIds: ['previous', 'current'], restartSteering }],
    preferences: [], pendingDecisions: [],
  }
  assert.deepEqual(appRestartSignal(task, run), { nodeId: task.id, source: 'steering', state: 'requested' })
  for (const state of ['pending', 'consumed'] as const) {
    const record = {
      canvasId: run.canvasId, runId: run.id, nodeId: task.id, source: 'steering' as const, state,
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

test('retained Quick Chat accepts renewed steering after withdrawal and expires the request on the next message', async t => {
  const workspace = process.cwd()
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  t.after(() => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })

  const inputs: string[] = []
  const reports: { attemptId: string; conditionMet: boolean }[] = []
  const replies: boolean[] = []
  let steering: RestartSteering | undefined
  let steer: (text: string) => Promise<void>
  let actions: (string | boolean)[]
  t.mock.method(childProcess, 'spawn', () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
    const threadId = 'chat'
    let turnId: string
    // Strings are user messages. Booleans are the worker's conditionMet reports.
    async function next(): Promise<void> {
      const action = actions.shift()
      if (typeof action === 'string') {
        await steer(action)
        steering = appRestartSteering({ text: action })
        return next()
      }
      if (typeof action === 'boolean') {
        send({ id: 'report-' + replies.length, method: 'item/tool/call',
          params: { threadId, turnId, tool: ready, arguments: { conditionMet: action } } })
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
      return next()
    })
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough() })
  })
  const respond = async () => assert.fail('Unexpected Codex request')
  const session = createChat(workspace, t.signal, respond)
  t.after(() => session.close())
  async function chat(node: Step, script: (string | boolean)[]) {
    steering = undefined
    actions = script
    replies.length = 0
    let attempt = ''
    const event = await runTask({
      node, workspace, prompt: node.instruction, signal: t.signal, respond, chat: () => session,
      live: {
        onSteer(send) {
          steer = send
          return () => {}
        },
      },
      onUsage: usage => { attempt = usage.attemptId },
      chatRestart: {
        steering: () => steering,
        ready(attemptId, conditionMet) {
          reports.push({ attemptId, conditionMet })
          return true
        },
      },
    })
    assert.equal(event.status, 'completed', event.output)
    return attempt
  }
  const attemptId = await chat({ ...task, restartApp: true }, [
    false, false, // Report readiness, then try a duplicate.
    'Do not restart Graphit.', false, // Try the withdrawn request again.
    conditional, false, true, true, // Only a verified condition can renew readiness, once.
  ])
  assert.match(inputs[0], /"source":"manual"/)
  assert.match(inputs[0], /graphit_app_restart_ready\(\{"conditionMet":false\}\)/)
  assert.deepEqual(replies, [true, false, false, false, true, false])
  await chat(task, [false, true])
  assert.match(inputs[1], /expired/)
  assert.doesNotMatch(inputs[1], /graphit_app_restart_ready/)
  assert.deepEqual(replies, [false, false])
  assert.deepEqual(reports, [{ attemptId, conditionMet: false }, { attemptId, conditionMet: true }])
})
