// node_modules/.bin/esbuild tests/chat-concurrency.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import { createChat } from '../src/codex'
import { runGraph, runTask } from '../src/runner'

test('Quick Chat and a node can edit the same files concurrently despite legacy path settings', async t => {
  const workspace = process.cwd()
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  const controller = new AbortController()
  const { signal } = controller
  t.after(() => {
    controller.abort()
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })

  // Hold the graph turn open while Quick Chat reuses one thread.
  let finishGraph: () => void
  const turns: string[] = []
  const inputs: string[][] = []
  let threads = 0
  t.mock.method(childProcess, 'spawn', () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const threadId = String(++threads)
    let delayedEdits: () => void
    const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
    stdin.on('data', chunk => {
      const { id, method, params } = JSON.parse(chunk.toString())
      if (id === undefined) return
      if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd: workspace } })
      if (method !== 'turn/start') return send({ id, result: {} })
      turns.push(params.outputSchema ? 'graph' : 'chat')
      inputs.push(params.input.map(({ text }: { text: string }) => text))
      const turnId = String(turns.length)
      const event = (method: string, data: object) => send({ method, params: { threadId, turnId, ...data } })
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      const finish = (text: string) => {
        event('item/completed', { item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text } })
        event('turn/completed', { turn: { id: turnId, status: 'completed' } })
      }
      if (params.outputSchema) {
        finishGraph = () => finish(JSON.stringify({ status: 'completed', output: 'Done', additions: [] }))
        return
      }
      const prompt = params.input[0].text
      if (prompt === 'Summarize the changes') {
        delayedEdits()
        return finish('Summarized')
      }
      const path = prompt === 'Edit the guide' ? 'docs/guide.md' : 'src/page.ts'
      const item = {
        id: 'edit', type: 'fileChange', status: 'completed', changes: [{ path, kind: { type: 'update' } }],
      }
      if (prompt === 'Edit the page') {
        const worker = { threadId: 'worker', turnId: 'worker-turn' }
        event('turn/started', { ...worker, turn: { id: worker.turnId } })
        delayedEdits = () => {
          event('item/completed', { item })
          event('item/completed', { ...worker, item })
        }
      }
      event('item/completed', { item })
      finish('Edited ' + path)
    })
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: () => stdout.end() })
  })

  const respond = async () => assert.fail('Unexpected Codex request')
  const task = { id: 'page', title: 'Page', instruction: 'Update the page', x: 0, y: 0, writeScope: ['src'] }
  let graphStatus: string | undefined
  const graph = runGraph({ title: 'Site', nodes: [task], edges: [] }, workspace,
    event => { graphStatus = event.status }, signal, respond)
  await drain()
  let session: ReturnType<typeof createChat> | undefined
  const edits: string[] = []
  function chat(prompt: string, writeScope?: string[]) {
    const node = { id: 'chat', title: '', instruction: prompt, x: 0, y: 0, writeScope }
    return runTask({ node, workspace, prompt, signal, respond,
      chat: () => session ??= createChat(workspace, signal, respond, {
        onProgress(item) { if (item.kind === 'tool' && item.editedPaths) edits.push(...item.editedPaths) },
      }),
    })
  }
  assert.equal((await chat('Edit the guide', [])).status, 'completed')
  const edit = chat('Edit the page', ['src/page.ts'])
  await drain()
  assert.deepEqual(turns, ['graph', 'chat', 'chat'])
  assert.equal((await edit).output, 'Edited src/page.ts')
  assert.equal(graphStatus, 'running')
  finishGraph!()
  await graph
  assert.equal(graphStatus, 'completed')
  assert.equal((await chat('Summarize the changes')).output, 'Summarized')
  assert.deepEqual(edits, [join(workspace, 'docs/guide.md'), join(workspace, 'src/page.ts')])
  assert.doesNotMatch(inputs.flat().join('\n'), /write scope|writeScope|Do not write any files|Write only to/i)
  assert.deepEqual(inputs.at(-1), ['Summarize the changes'])
})
