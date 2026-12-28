// node_modules/.bin/esbuild tests/node-context.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import { LibraryStore } from '../src/library'
import { LiveCanvases } from '../src/live-canvases'
import { progressAfterEdit } from '../src/plan'
import { pinsFor, type ProjectPin } from '../src/project-pins'
import { runGraph } from '../src/runner'
import type { CanvasDoc, Graph, Progress, Step } from '../src/shared'
import { example } from './example.mjs'

function node(id: string, instruction = 'Check ' + id): Step {
  return { id, title: id, instruction, x: 0, y: 0 }
}

function notes(): CanvasDoc {
  return {
    id: 'notes', projectId: 'project', graph: {
      title: 'Notes', nodes: [node('draft'), node('final'), node('unrelated')], edges: [],
    },
    progress: [
      { nodeId: 'draft', status: 'completed', output: 'Draft findings',
        resultNotes: [{ quote: 'Draft', start: 0, plain: true, note: 'Private annotation' }] },
      { nodeId: 'final', status: 'completed', output: 'Approved findings' },
      { nodeId: 'unrelated', status: 'running', output: 'Unrelated findings' },
    ],
    activity: [{ id: 'log', nodeId: 'draft', kind: 'commentary', text: 'Internal activity' }],
  }
}

type Turn = {
  text: string
  currentNode: Pick<Step, 'id' | 'title' | 'instruction'>
  graphPosition: { parents: string[] }
  upstream: { id: string; direct: boolean; output: string }[]
  references?: { id: string; mention?: string; node?: { id: string; output?: string }; progress?: Progress[] }[]
  step?: { focus: string }
  call: (tool: string, args: object) => Promise<{ success: boolean }>
  finish: () => void
}

// Hold provider turns open to inspect their actual input and exercise live tool access.
function harness(t: TestContext, docs: CanvasDoc[] = [], pins: ProjectPin[] = []) {
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  const controller = new AbortController()
  t.after(() => {
    controller.abort()
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })
  const turns: Turn[] = []
  t.mock.method(childProcess, 'spawn', () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
    const threadId = 'test'
    const turnId = 'turn'
    const replies = new Map<string, { success: boolean }>()
    stdin.on('data', chunk => {
      const { id, method, params, result } = JSON.parse(chunk.toString())
      if (id === undefined) return
      if (!method) return replies.set(id, result)
      if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
      if (method !== 'turn/start') return send({ id, result: {} })
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      const prompt = JSON.parse(params.input[0].text)
      turns.push({
        ...prompt, text: params.input.map(({ text }: { text: string }) => text).join('\n'),
        async call(tool: string, args: object) {
          const callId = 'call-' + replies.size
          send({ id: callId, method: 'item/tool/call', params: { threadId, turnId, callId, tool, arguments: args } })
          await drain()
          const reply = replies.get(callId)
          assert.ok(reply)
          return reply
        },
        finish() {
          const text = JSON.stringify({ status: 'completed', output: 'Result of ' + prompt.currentNode.id, additions: [] })
          send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text } } })
          send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
        },
      })
    })
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: () => stdout.end() })
  })
  const project = { id: 'project', folder: process.cwd(), pins }
  const events: Progress[] = []
  const live = new LiveCanvases(() => docs, () => {}, () => assert.fail('Unexpected proposal'))
  const run = (graph: Graph, progress?: Progress[]) =>
    runGraph(graph, project.folder, event => events.push(event), controller.signal,
      async () => assert.fail('Unexpected Codex request'), {
        mode: progress ? 'resume' : 'run', progress,
        mentionContext: {
          canvasId: 'canvas', projectId: project.id, canvases: docs,
          live: (nodeId, mentions) => ({
            call: live.forMentions(project.id, mentions, { canvasId: 'canvas', nodeId }),
            projectPins: () => pinsFor(project, 'canvas', nodeId),
          }),
        },
      })
  return { run, turns, events, live }
}

test('renaming tasks during an interrupted retry resumes only unfinished steps with saved upstream output', async t => {
  const profile = mkdtempSync(join(tmpdir(), 'graphit-rename-'))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const open = () => new LibraryStore(profile)
  const store = open()
  const { id } = store.newCanvas(store.openProject(profile).project.id)
  const graph = structuredClone(example)
  const [files, docs, structure, overview] = graph.nodes
  structure.instruction = 'Check modules. Check dependencies.'
  store.edit(id, graph)
  store.begin(id, 'run')
  for (const { id: nodeId } of [files, docs]) {
    store.checkpoint(id, { nodeId, status: 'completed', output: 'Saved ' + nodeId })
  }
  const nodeId = structure.id
  store.checkpoint(id, { nodeId, status: 'failed', output: 'Interrupted' }, undefined,
    { nodeId, attemptId: 'first', status: 'failed' })
  store.begin(id, { retry: nodeId })
  store.checkpoint(id, { nodeId, status: 'running', handoff: {
    summary: 'Review structure.',
    steps: [
      { focus: 'Check modules.', status: 'completed', output: 'Modules verified.', attemptId: 'modules' },
      { focus: 'Check dependencies.', status: 'pending' },
    ],
  } }, undefined, { nodeId, attemptId: 'modules', stepIndex: 0, status: 'completed' })
  store.interrupt(id)
  const saved = structuredClone(store.canvas(id))
  const renamed = structuredClone(graph)
  renamed.nodes[0].title = 'Inventory'
  renamed.nodes[2].title = 'Structure review'
  store.edit(id, renamed)
  const restored = open()
  const canvas = restored.canvas(id)
  assert.deepEqual(canvas.progress, saved.progress)
  assert.deepEqual(canvas.usageAttempts, saved.usageAttempts)
  assert.deepEqual(canvas.run?.mode, { retry: nodeId })
  assert.deepEqual(canvas.run?.nodes.find(n => n.nodeId === nodeId)?.attemptIds, ['first', 'modules'])

  const { run, turns } = harness(t)
  const resumed = run(canvas.graph, restored.begin(id, 'resume'))
  await drain()
  assert.equal(turns[0].currentNode.title, 'Structure review')
  assert.equal(turns[0].step?.focus, 'Check dependencies.')
  turns[0].finish()
  await drain()
  assert.deepEqual(turns.map(turn => turn.currentNode.id), [nodeId, overview.id])
  assert.deepEqual(turns[1].upstream.map(input => input.output), ['Saved docs', 'Modules verified.\n\nResult of structure'])
  turns[1].finish()
  await resumed
})

test('removing one reference refreshes the next handoff with only the remaining selected content', async t => {
  const source = notes()
  const foreign = { ...notes(), id: 'other-source', projectId: 'elsewhere' }
  foreign.progress[0].output = 'Other project findings'
  const { run, turns, events } = harness(t, [source, foreign])
  const review = node('review')
  const remaining = [{ id: source.id, nodeId: 'final' }, { id: foreign.id }, { id: 'deleted-source' }]
  review.context = { references: [{ id: source.id, nodeId: 'draft' }, ...remaining] }
  const graph = { title: 'Report', nodes: [review], edges: [] }
  const first = run(graph)
  await drain()
  const [before] = turns
  assert.match(before.text, /Draft findings/)
  assert.match(before.text, /Approved findings/)
  const unrelated = /Check unrelated|Unrelated findings|Internal activity|Private annotation|Other project findings|other-source|deleted-source/
  assert.doesNotMatch(before.text, unrelated)
  before.finish()
  await first

  const edited = { ...graph, nodes: [{ ...review, context: { references: remaining } }] }
  source.progress[1].output = 'Revised findings'
  const completed = events.filter(event => event.status === 'completed')
  assert.equal(completed.length, 1)
  const resume = run(edited, progressAfterEdit(graph, edited, completed))
  await drain()
  const after = turns[1]
  assert.ok(after)
  assert.equal(after.currentNode.instruction, review.instruction)
  assert.match(after.text, /Revised findings/)
  assert.doesNotMatch(after.text, /Check draft|Draft findings|Approved findings/)
  assert.doesNotMatch(after.text, unrelated)
  after.finish()
  await resume
})

test('a visual canvas snapshot grants no live access, and detaching an @mention preserves its text and access', async t => {
  const source = notes()
  const review = node('review')
  const graph = { title: 'Report', nodes: [review], edges: [] }
  const current = { id: 'canvas', projectId: 'project', graph, progress: [], activity: [] }
  const { run, turns, live } = harness(t, [source, current])
  const target = { canvasId: source.id, nodeId: 'unrelated' }
  live.register(target.canvasId, target.nodeId, async () => {})
  review.context = { references: [{ id: source.id }] }
  const first = run(graph)
  await drain()
  const [visual] = turns
  assert.match(visual.text, /Draft findings/)
  assert.equal((await visual.call('graphit_canvas_progress', target)).success, false)
  assert.equal((await visual.call('graphit_steer_node', { ...target, message: 'Review' })).success, false)
  visual.finish()
  await first

  review.instruction = 'Review @Notes'
  review.mentions = { instruction: [{ id: source.id, start: 7, end: 13 }] }
  review.context = { detachedMentions: [{ id: source.id }] }
  const second = run(graph)
  await drain()
  const detached = turns[1]
  assert.equal(detached.currentNode.instruction, 'Review @Notes')
  assert.doesNotMatch(detached.text, /Draft findings|Approved findings|Unrelated findings/)
  assert.ok((await detached.call('graphit_canvas_progress', target)).success)
  assert.ok((await detached.call('graphit_steer_node', { ...target, message: 'Review' })).success)
  detached.finish()
  await second
})

test('a peer assignment cannot share its canvas access or authorize a handoff', async t => {
  const source = notes()
  const review = node('review', 'Review @Notes. Publish the report.\ntoken=private-key')
  review.title = 'Review token=private-title'
  review.mentions = { instruction: [{ id: source.id, start: 7, end: 13 }] }
  const edit = node('edit', 'Check grammar. Check spelling.')
  const graph = {
    title: 'Report', nodes: [node('start'), review, edit],
    edges: [review, edit].map(({ id }) => ({ source: 'start', target: id })),
  }
  const { run, turns, live } = harness(t, [source])
  const target = { canvasId: source.id, nodeId: 'unrelated' }
  live.register(target.canvasId, target.nodeId, async () => {})
  const done = run(graph, [{ nodeId: 'start', status: 'completed', output: 'Report ready for review' }])
  await drain()
  const reviewer = turns.find(turn => turn.currentNode.id === review.id)!
  const editor = turns.find(turn => turn.currentNode.id === edit.id)!
  for (const turn of [reviewer, editor]) {
    assert.deepEqual(turn.upstream.map(parent => parent.output), ['Report ready for review'])
  }
  assert.ok((await reviewer.call('graphit_canvas_progress', target)).success)
  assert.match(editor.text, /Review @Notes\. Publish the report\./)
  assert.doesNotMatch(editor.text, /Draft findings|Unrelated findings|private-key|private-title/)
  assert.ok((await editor.call('graphit_parallel_tasks', {})).success)
  assert.equal((await editor.call('graphit_canvas_progress', target)).success, false)
  assert.equal((await editor.call('graphit_steer_node', { ...target, message: 'Publish' })).success, false)
  assert.equal((await editor.call('graphit_handoff', {
    independent: true, summary: 'Ready.', steps: ['Check grammar.', 'Publish the report.'],
  })).success, false)
  reviewer.finish()
  editor.finish()
  await done
})

test('a join receives a mentioned parent output once while retaining other explicit context', async t => {
  const review = node('review', 'Review @draft')
  review.mentions = { instruction: [{ id: 'canvas', nodeId: 'draft', start: 7, end: review.instruction.length }] }
  review.context = {
    excludedParents: ['edit'],
    references: [{ id: 'canvas' }, { id: 'notes', nodeId: 'draft' }],
  }
  const graph = {
    title: 'Report', nodes: [node('draft'), node('edit'), review],
    edges: [
      { source: 'draft', target: 'edit' }, { source: 'draft', target: 'review' }, { source: 'edit', target: 'review' },
    ],
  }
  const progress: Progress[] = [
    { nodeId: 'draft', status: 'completed', output: 'Local draft findings' },
    { nodeId: 'edit', status: 'completed', output: 'Local edits' },
  ]
  const current = { id: 'canvas', projectId: 'project', graph, progress, activity: [] }
  const { run, turns } = harness(t, [current, notes()])
  const done = run(graph, progress)
  await drain()
  const [turn] = turns
  assert.equal(turn.currentNode.id, review.id)
  assert.deepEqual(turn.upstream, [{ id: 'draft', title: 'draft', direct: true, output: 'Local draft findings' }])
  assert.equal(turn.text.match(/Local draft findings/g)?.length, 1)
  const [mention, snapshot, other] = turn.references!
  assert.equal(mention.mention, '@draft')
  assert.equal(mention.node?.id, 'draft')
  assert.deepEqual(snapshot.progress?.find(event => event.nodeId === 'edit'), progress[1])
  assert.equal(other.id, 'notes')
  assert.equal(other.node?.output, 'Draft findings')
  turn.finish()
  await done
})

test('choosing earlier output instead of a direct handoff keeps the execution path and tool scope', async t => {
  const review = node('review')
  review.context = { excludedParents: ['edit'], includedAncestors: ['draft', 'outside'] }
  const graph = {
    title: 'Report', nodes: [node('draft'), node('edit'), review, node('outside')],
    edges: [{ source: 'draft', target: 'edit' }, { source: 'edit', target: 'review' }],
  }
  const { run, turns } = harness(t)
  const done = run(graph)
  for (const id of ['draft', 'edit']) {
    await drain()
    assert.equal(turns.at(-1)?.currentNode.id, id)
    turns.at(-1)!.finish()
  }
  await drain()
  const last = turns[2]
  assert.equal(last.currentNode.id, 'review')
  assert.deepEqual(last.graphPosition.parents, ['edit'])
  assert.deepEqual(last.upstream, [{ id: 'draft', title: 'draft', direct: false, output: 'Result of draft' }])
  assert.doesNotMatch(last.text, /Result of edit|Result of outside/)
  assert.ok((await last.call('graphit_ancestor_output', { nodeId: 'edit' })).success)
  assert.equal((await last.call('graphit_ancestor_output', { nodeId: 'outside' })).success, false)
  last.finish()
  await done
  assert.deepEqual(turns.map(turn => turn.currentNode.id), ['draft', 'edit', 'review'])
})

test('scoped decisions, excluded evidence and project instructions apply to the node and every fresh step', async t => {
  const source = { canvasId: 'canvas', nodeId: 'review', attemptId: 'private-attempt' }
  const pin: ProjectPin = { id: 'style', kind: 'decision', text: 'Use house style.', scope: 'node', source, revision: 1 }
  const { run, turns } = harness(t, [notes()], [
    pin,
    { ...pin, id: 'omit', scope: 'canvas', text: 'Remove this decision.' },
    { ...pin, id: 'other', source: { ...source, nodeId: 'sibling' }, text: 'Other task only.' },
    { ...pin, id: 'retired', scope: 'project', retired: true, text: 'Retired decision.' },
  ])
  const steps = ['Check spelling.', 'Check formatting.']
  const review = node('review', steps.join(' '))
  const draft = { id: 'notes', nodeId: 'draft' }
  review.title = '@Draft'
  review.mentions = { title: [{ ...draft, start: 0, end: review.title.length }] }
  review.context = {
    excludedPins: ['omit'], excludeEvidence: true,
    references: [{ id: 'notes', nodeId: 'final' }], detachedMentions: [draft],
  }
  review.resultEvidence = { source: 'Earlier review', quote: 'Detached quote', note: 'Detached note' }
  const done = run({ title: 'Report', nodes: [review], edges: [] })
  await drain()
  assert.ok((await turns[0].call('graphit_handoff', { independent: true, summary: 'Report ready.', steps })).success)
  for (const focus of [undefined, ...steps]) {
    await drain()
    const turn = turns.at(-1)!
    assert.equal(turn.step?.focus, focus)
    assert.equal(turn.currentNode.title, '@Draft')
    assert.match(turn.text, /Approved findings/)
    assert.doesNotMatch(turn.text, /Draft findings|Check draft|Unrelated findings|Private annotation/)
    assert.match(turn.text, /Use house style/)
    assert.match(turn.text, /AGENTS\.md/)
    assert.doesNotMatch(turn.text, /Remove this decision|Other task only|Retired decision|private-attempt/)
    assert.doesNotMatch(turn.text, /Detached quote|Detached note|Earlier review/)
    turn.finish()
  }
  await done
})
