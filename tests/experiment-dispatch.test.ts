// node_modules/.bin/esbuild tests/experiment-dispatch.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import { createChat } from '../src/codex'
import { runGraph, runTask } from '../src/runner'
import type { Progress, WorkHandoff } from '../src/shared'
import type { TaskCheckout } from '../src/task-runner'

const respond = async () => assert.fail('Unexpected Codex request')
const node = { id: 'task', title: 'Review', instruction: 'Check the guide. Check the script.', x: 0, y: 0 }

function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-dispatch-')))
  const workspace = join(root, 'worktree')
  const other = join(root, 'other')
  mkdirSync(workspace)
  mkdirSync(other)
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  const controller = new AbortController()
  const { signal } = controller
  t.after(() => {
    controller.abort()
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
    rmSync(root, { recursive: true, force: true })
  })
  const turns: { cwd: string; input: string }[] = []
  const server: { onThread?: () => void; edit?: string; worker?: string; fail?: boolean } = {}
  t.mock.method(childProcess, 'spawn', (_binary: string, _args: string[], { cwd }: { cwd: string }) => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
    const threadId = 'thread'
    stdin.on('data', chunk => {
      const { id, method, params } = JSON.parse(chunk.toString())
      if (id === undefined) return
      if (method === 'thread/start') {
        server.onThread?.()
        return send({ id, result: { cwd, thread: { id: threadId } } })
      }
      if (method !== 'turn/start') return send({ id, result: {} })
      turns.push({ cwd, input: params.input.map(({ text }: { text: string }) => text).join('\n') })
      send({ id, result: { turn: { id: 'turn', status: 'inProgress' } } })
      const complete = (item: object) => send({ method: 'item/completed', params: { threadId, item } })
      if (server.edit) {
        const item = { id: 'file', type: 'fileChange', status: 'completed', changes: [{ path: server.edit }] }
        if (!server.worker) complete(item)
        else {
          send({ method: 'thread/started', params: { thread: { id: 'worker', cwd: server.worker } } })
          send({ method: 'item/completed', params: { threadId: 'worker', turnId: 'child', item } })
        }
      }
      const text = params.outputSchema
        ? JSON.stringify({ status: server.fail ? 'failed' : 'completed', output: 'Result', additions: [] }) : 'Reply'
      complete({ type: 'agentMessage', phase: 'final_answer', text })
      send({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } })
    })
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: () => stdout.end() })
  })
  const chat = (options: TaskCheckout, writeScope?: string[], folder = workspace) => runTask({
    node: { ...node, writeScope }, workspace: folder, prompt: node.instruction, signal, respond,
    chat: () => createChat(folder, signal, respond), ...options,
  })
  const graph = async (options: TaskCheckout, resume?: WorkHandoff, emit?: (event: Progress) => void) => {
    const progress: Progress[] = []
    await runGraph({ title: 'Trial', nodes: [node], edges: [] }, workspace, event => {
      progress.push(event)
      emit?.(event)
    }, signal, respond, {
      ...options, mode: resume ? 'resume' : 'run',
      progress: resume && [{ nodeId: node.id, status: 'stopped', handoff: resume }],
    })
    return progress.at(-1)!
  }
  return { workspace, other, server, turns, graph, chat, controller }
}

test('a graph holds its worktree through the revision checkpoint while other experiments can run', async t => {
  const { workspace, other, turns, graph, chat } = setup(t)
  const revisions = [{ root: workspace, head: 'a'.repeat(40) }]
  let finish!: () => void
  let switched = false
  const verifyExperiment = () => { if (switched) throw new Error('Branch changed') }
  const running = graph({
    verifyExperiment,
    resultRevisions: () => new Promise(resolve => { finish = () => resolve(revisions) }),
  }, undefined, event => { if (event.status === 'completed') switched = true })
  await drain()
  const queued = chat({ verifyExperiment })
  assert.equal((await chat({ verifyExperiment }, undefined, other)).status, 'completed')
  assert.deepEqual(turns.map(turn => turn.cwd), [workspace, other])
  assert.ok(turns[0].input.includes(JSON.stringify([workspace])))
  assert.ok(turns[1].input.includes(JSON.stringify([other])))
  finish()
  assert.deepEqual((await running).resultRevisions, revisions)
  assert.match((await queued).output!, /Branch changed/)
  assert.equal(turns.length, 2)
})

test('experiments reject outside declarations and reported edits and retain narrower or read-only scopes', async t => {
  const { workspace, other, turns, chat, server } = setup(t)
  const experiment = { verifyExperiment() {} }
  const alias = join(workspace, 'outside')
  symlinkSync(other, alias, 'junction')
  for (const path of [other, join(alias, 'guide.md')]) {
    assert.match((await chat(experiment, [path])).output!, /outside the experiment/)
  }
  assert.equal(turns.length, 0)
  server.edit = join(other, 'guide.md')
  assert.match((await chat(experiment)).output!, /outside the declared write scope/)
  assert.equal((await chat({}, [other])).status, 'completed')
  server.edit = 'docs/guide.md'
  assert.equal((await chat(experiment, ['docs'])).status, 'completed')
  assert.equal((await chat(experiment, [])).status, 'failed')
  assert.equal((await chat(experiment, ['src'])).status, 'failed')
})

test('relative worker patches in an experiment use the worker folder', async t => {
  const { workspace, other, server, chat } = setup(t)
  const experiment = { verifyExperiment() {} }
  server.edit = 'page.ts'
  server.worker = other
  assert.match((await chat(experiment)).output!, /outside the declared write scope/)
  server.worker = join(workspace, 'src')
  assert.equal((await chat(experiment, ['src'])).status, 'completed')
})

test('changing branches during thread setup or before publishing a result blocks the turn', async t => {
  const { workspace, server, turns, graph, chat } = setup(t)
  let switched = false
  const verifyExperiment = () => { if (switched) throw new Error('Branch changed') }
  server.onThread = () => { switched = true }
  assert.match((await graph({ verifyExperiment })).output!, /Branch changed/)
  assert.equal(turns.length, 0)
  switched = false
  delete server.onThread
  const event = await chat({ verifyExperiment, async resultRevisions() {
    switched = true
    return [{ root: workspace, head: 'b'.repeat(40) }]
  } })
  assert.equal(event.status, 'failed')
  assert.match(event.output!, /Branch changed/)
  assert.equal(event.resultRevisions, undefined)
})

test('resumed handoffs recheck each new worker and record the final checkout even for a failed result', async t => {
  const { workspace, turns, graph, server } = setup(t)
  const resume: WorkHandoff = { summary: 'Review', steps: [
    { focus: 'Check the guide.', status: 'pending' }, { focus: 'Check the script.', status: 'pending' },
  ] }
  let switched = false
  const revisions = [{ root: workspace, head: 'c'.repeat(40) }]
  const options = {
    verifyExperiment() { if (switched) throw new Error('Branch changed') },
    resultRevisions: async () => revisions,
  }
  const interrupted = await graph(options, resume, event => {
    if (event.handoff?.steps[0].status === 'completed') switched = true
  })
  assert.equal(turns.length, 1)
  assert.match(interrupted.output!, /Branch changed/)
  switched = false
  server.fail = true
  const event = await graph(options, interrupted.handoff)
  assert.equal(event.status, 'failed')
  assert.deepEqual(event.resultRevisions, revisions)
})

test('a failed Git read preserves output and Stop releases a pending revision lookup', async t => {
  const { controller, graph, chat } = setup(t)
  const unavailable = { async resultRevisions() { throw new Error('Git unavailable') } }
  assert.equal((await graph(unavailable)).output, 'Result')
  assert.equal((await chat(unavailable)).output, 'Reply')
  const pending = graph({ resultRevisions: () => new Promise(() => controller.abort()) })
  assert.equal((await pending).status, 'stopped')
})
