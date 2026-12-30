// node_modules/.bin/esbuild tests/scheduler.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import type { AgentBuildDecision } from '../src/agent-build-decisions'
import type { BuildBackend } from '../src/build-needs'
import type { ChildNeed } from '../src/child-needs'
import type { Live } from '../src/codex'
import type { CodexResponder } from '../src/codex-request'
import { progressAfterEdit, progressForRun, runOrder, runPath, startNodeId } from '../src/plan'
import { pinsFor, type ProjectPin } from '../src/project-pins'
import type { ResolveProvider } from '../src/providers'
import type { ResultEvidence } from '../src/result-evidence'
import { runGraph } from '../src/runner'
import type { Activity, Graph, ModelSettings, Progress, RunMode, UsageAttempt } from '../src/shared'
import type { TaskCheckout } from '../src/task-runner'

// Both branches feed the join, but the left branch has an extra step.
const graph: Graph = {
  title: 'Split',
  startId: 'start',
  nodes: ['outside', 'start', 'left', 'right', 'deeper', 'join'].map(id => ({
    id, title: id, instruction: id === 'outside' ? '' : 'Do ' + id, x: 0, y: 0,
  })),
  edges: [
    ['outside', 'start'], ['outside', 'join'], ['start', 'left'], ['start', 'right'],
    ['left', 'deeper'], ['deeper', 'join'], ['right', 'join'],
  ].map(([source, target]) => ({ source, target })),
}
const checkpoints: Progress[] = ['start', 'left', 'right', 'deeper', 'join'].map(nodeId => ({
  nodeId, status: 'completed', output: 'Saved ' + nodeId,
}))

type Prompt = {
  currentNode: { id: string; title: string; instruction: string }
  buildDecisions?: AgentBuildDecision[]
  resultEvidence?: ResultEvidence
  step?: { focus: string; summary: string }
  developerSteering?: string[]
  graphPosition: { startId: string; parents: string[]; siblings: string[]; children: string[] }
  otherUserNodes: { id: string; parents: string[] | null }[]
  upstream: { id: string; title: string; direct: boolean; output: string }[]
  parallelTasks: {
    id: string; title: string; instruction: string; status: string
    focus?: string; commentary?: string; editedPaths?: string[]
  }[]
  references?: { field: string; node: unknown }[]
}

type ToolReply = { success: boolean; contentItems: { text: string }[] }
const change = (path: string, move_path?: string) => ({ path, kind: { type: 'update', move_path }, diff: '+edit' })
type Turn = Prompt & {
  input: string[]
  model?: string
  effort?: string
  tools: string[]
  finish: (status?: string, output?: string) => void
  lookup: (nodeId: string) => Promise<ToolReply>
  refreshBuilds: (args?: unknown) => Promise<ToolReply>
  refreshPeers: (args?: unknown) => Promise<ToolReply>
  comment: (text: string, worker?: boolean) => void
  handoff: (args: unknown) => Promise<ToolReply>
  patch: (file: ReturnType<typeof change>, options?: { status?: string; worker?: boolean }) => void
  requestPatch: (file: ReturnType<typeof change>) => Promise<unknown>
}

// Hold each Codex turn open until the test returns its result. This exercises
// concurrent work and joins without wall-clock thresholds or a real CLI.
function harness(t: TestContext, canvas = graph, options: {
  buildBackend?: BuildBackend
  resultRevisions?: TaskCheckout['resultRevisions']
  checkpoint?: (event: Progress, attempt?: UsageAttempt) => void
  resolveProvider?: ResolveProvider
  live?: (nodeId: string) => Live
  respond?: CodexResponder
} = {}) {
  const turns = new Map<string, Turn>()
  const history: Turn[] = []
  const threads: { ephemeral: boolean; othersOpen: boolean; closed: () => boolean }[] = []
  let nextThread = 0
  const previous = process.env.GRAPHIT_CODEX
  process.env.GRAPHIT_CODEX = process.execPath
  t.after(() => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
  })
  t.mock.method(childProcess, 'spawn', () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const send = (packet: object) => stdout.write(JSON.stringify(packet) + '\n')
    const threadId = 'test-' + ++nextThread
    const turnId = 'turn'
    let nextPatch = 0
    let tools: string[] = []
    const replies = new Map<string, unknown>()
    stdin.on('data', chunk => {
      const { id, method, params, result } = JSON.parse(chunk.toString())
      if (id === undefined) return
      if (!method) return replies.set(id, result)
      if (method === 'thread/start') {
        tools = params.dynamicTools?.map(({ name }: { name: string }) => name) ?? []
        threads.push({
          ephemeral: params.ephemeral, othersOpen: threads.some(thread => !thread.closed()),
          closed: () => stdin.writableEnded,
        })
        return send({ id, result: {
          cwd: process.cwd(), thread: { id: threadId }, model: 'default', modelProvider: params.modelProvider,
        } })
      }
      if (method !== 'turn/start') return send({ id, result: {} })
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      const prompt: Prompt = JSON.parse(params.input[0].text)
      const name = prompt.currentNode.title
      async function request(method: string, fields: object) {
        const callId = 'call-' + replies.size
        send({ id: callId, method, params: { threadId, turnId, callId, ...fields } })
        await drain()
        const reply = replies.get(callId)
        assert.ok(reply)
        return reply
      }
      function call(tool: string, args: unknown) {
        return request('item/tool/call', { tool, arguments: args }) as Promise<ToolReply>
      }
      const turn: Turn = {
        ...prompt, model: params.model, effort: params.effort, tools,
        input: params.input.map(({ text }: { text: string }) => text),
        lookup(nodeId) {
          assert.ok(tools.includes('graphit_ancestor_output'))
          return call('graphit_ancestor_output', { nodeId })
        },
        refreshBuilds: (args = {}) => call('graphit_build_decisions', args),
        refreshPeers: (args = {}) => call('graphit_parallel_tasks', args),
        comment(text, worker) {
          if (worker) {
            send({ method: 'thread/started', params: { thread: {
              id: 'worker', parentThreadId: threadId, agentNickname: 'Ada',
            } } })
            send({ method: 'turn/started', params: { threadId: 'worker', turn: { id: turnId, status: 'inProgress' } } })
          }
          send({ method: 'item/completed', params: { threadId: worker ? 'worker' : threadId, turnId, item: {
            id: 'note', type: 'agentMessage', phase: 'commentary', text,
          } } })
          if (worker) send({ method: 'turn/completed', params: {
            threadId: 'worker', turn: { id: turnId, status: 'completed' },
          } })
        },
        handoff: args => call('graphit_handoff', args),
        patch(file, { status = 'completed', worker } = {}) {
          send({ method: 'item/completed', params: {
            threadId: worker ? 'worker' : threadId, turnId,
            item: { id: 'patch-' + ++nextPatch, type: 'fileChange', status, changes: [file] },
          } })
        },
        requestPatch(file) {
          const itemId = 'patch-' + ++nextPatch
          send({ method: 'item/fileChange/patchUpdated', params: { threadId, turnId, itemId, changes: [file] } })
          return request('item/fileChange/requestApproval', { itemId })
        },
        finish(status = 'completed', output = 'Result ' + name) {
          const text = JSON.stringify({ status, output, additions: [] })
          send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text } } })
          send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
        },
      }
      turns.set(prompt.currentNode.id, turn)
      history.push(turn)
      // Codex item IDs are scoped to a thread. Steps may reuse the same ID.
      if (prompt.step) send({ method: 'item/completed', params: { threadId, turnId, item: {
        id: 'work', type: 'agentMessage', phase: 'commentary', text: 'Checking ' + prompt.step.focus,
      } } })
      send({ method: 'thread/tokenUsage/updated', params: {
        threadId, turnId, tokenUsage: { total: { inputTokens: history.length } },
      } })
    })
    return Object.assign(new EventEmitter(), {
      stdin, stdout, stderr: new PassThrough(), exitCode: null, kill: () => stdout.end(),
    })
  })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const events: Progress[] = []
  const usage: UsageAttempt[] = []
  const activity: Activity[] = []
  const run = (mode: RunMode = 'run', progress: Progress[] = [], signal = controller.signal) =>
    runGraph(canvas, process.cwd(), options.checkpoint ?? (event => events.push(event)), signal,
      options.respond ?? (async () => assert.fail('Unexpected Codex request')), {
        mode, progress, atomicCheckpoints: !!options.checkpoint, buildBackend: options.buildBackend,
        resolveProvider: options.resolveProvider, resultRevisions: options.resultRevisions,
        onUsage: event => usage.push(event), onActivity: event => activity.push(event),
        mentionContext: {
          canvasId: 'canvas', projectId: 'project', live: options.live ?? (() => ({})),
          canvases: [{ id: 'canvas', projectId: 'project', graph: canvas, activity: [], progress }],
        },
      })
  return { turns, history, threads, events, usage, activity, run, controller }
}

const handoff = {
  independent: true, summary: 'The entry points are guide.md and setup.sh.',
  steps: ['Review the onboarding guide.', 'Check the install script.'],
}
const reviewSettings = { model: 'docs', effort: 'high' }
const review: Graph = {
  title: 'Onboarding',
  nodes: [
    { id: 'check', title: 'Check', instruction: handoff.steps.join(' '), x: 0, y: 0,
      modelSettings: reviewSettings, inheritedModelSettings: reviewSettings },
    { id: 'report', title: 'Report', instruction: 'Summarize the findings.', x: 0, y: 0 },
  ],
  edges: [{ source: 'check', target: 'report' }],
}

const previewBackend: BuildBackend = {
  loaded: () => false,
  async inspect() {
    const target = { target: 'preview', inputKey: 'private-key', packaged: false }
    return { target, verified: { ...target, capabilities: ['navigation'], path: 'private-path' } }
  },
  async build() { assert.fail('The preview is already verified') },
}

async function checkBuildContext(turn: Turn, expected: Omit<AgentBuildDecision, 'reason'>[]) {
  assert.deepEqual(turn.buildDecisions?.map(({ reason, ...decision }) => decision), expected)
  assert.doesNotMatch(turn.input.join('\n'), /private-key|private-path/)
  const guidance = turn.input.slice(1).join('\n')
  assert.match(guidance, /buildDecisions[^.]*informational/i)
  assert.match(guidance, /scheduler alone[^.]*build handoff/i)
  assert.doesNotMatch(guidance, /restart|relaunch/i)
  assert.ok(turn.tools.includes('graphit_build_decisions'))
  const refreshed = await turn.refreshBuilds()
  assert.equal(refreshed.success, true)
  assert.deepEqual(JSON.parse(refreshed.contentItems[0].text), { buildDecisions: turn.buildDecisions })
}

test('declared project checks follow their producer and consumer through a handoff without granting authority', async t => {
  const canvas = structuredClone(review)
  const common = { producerIds: ['edit'], reason: 'Verify this release candidate.' }
  const needs: ChildNeed[] = [
    { ...common, kind: 'artifact', target: 'Rehearsal Compose definition and volume mappings' },
    { ...common, kind: 'runtime', target: 'Private HTTPS rehearsal' },
  ]
  canvas.nodes[0].needs = needs
  canvas.nodes.unshift({ id: 'edit', title: 'Edit', instruction: 'Prepare the inputs.', x: 0, y: 0 })
  canvas.edges.unshift({ source: 'edit', target: 'check' })
  const { turns, run } = harness(t, canvas)
  const finished = run()
  await drain()
  async function checkRequirements(turn: Turn) {
    assert.deepEqual(turn.buildDecisions?.map(({ reason, ...decision }) => decision),
      needs.map(need => ({ childId: 'check', need, state: 'declared' })))
    const guidance = turn.input.slice(1).join('\n')
    assert.match(guidance, /unverified project requirements/i)
    assert.match(guidance, /verify the requirement/i)
    assert.match(guidance, /grant no permissions/i)
    assert.doesNotMatch(guidance, /scheduler alone|restart|relaunch/i)
    const refreshed = await turn.refreshBuilds()
    assert.deepEqual(JSON.parse(refreshed.contentItems[0].text), { buildDecisions: turn.buildDecisions })
  }
  const producer = turns.get('edit')!
  await checkRequirements(producer)
  assert.ok(!turns.has('check'))
  producer.finish()
  await drain()
  const consumer = turns.get('check')!
  await checkRequirements(consumer)
  assert.ok((await consumer.handoff(handoff)).success)
  consumer.finish()
  for (const focus of handoff.steps) {
    await drain()
    const step = turns.get('check')!
    assert.equal(step.step?.focus, focus)
    await checkRequirements(step)
    step.finish()
  }
  await drain()
  const report = turns.get('report')!
  assert.equal(report.buildDecisions, undefined)
  assert.ok(!report.tools.includes('graphit_build_decisions'))
  report.finish()
  await finished
})

test('build decisions at a join scope producer steps and show verified requirements when the child resumes', async t => {
  const canvas = structuredClone(graph)
  const preview: ChildNeed = {
    kind: 'artifact', target: 'preview', producerIds: ['right', 'deeper'], reason: 'Inspect the combined preview.',
  }
  const navigation: ChildNeed = {
    kind: 'runtime', target: 'navigation', producerIds: ['deeper'], reason: 'Exercise the new shortcuts.',
  }
  const source: ChildNeed = { kind: 'source', producerIds: ['right'], reason: 'Read the template changes.' }
  const needs = [preview, navigation, source]
  canvas.nodes.find(node => node.id === 'join')!.needs = needs
  canvas.nodes.find(node => node.id === 'deeper')!.instruction = handoff.steps.join(' ')
  canvas.edges.push({ source: 'left', target: 'join' })
  let loaded = false
  const { turns, history, events, run } = harness(t, canvas, {
    buildBackend: { ...previewBackend, loaded: capability => loaded && capability === navigation.target },
  })
  const done = run('resume', [checkpoints[0]])
  await drain()
  const left = turns.get('left')!
  assert.doesNotMatch(left.input.join('\n'), /buildDecisions|combined preview|new shortcuts|template changes/)
  assert.ok(!left.tools.includes('graphit_build_decisions'))
  assert.equal((await left.refreshBuilds()).success, false)
  left.finish()
  await drain()
  const right = turns.get('right')!
  const shared = { childId: 'join', need: preview, state: 'waiting' } as const
  await checkBuildContext(right, [shared, { childId: 'join', need: source, state: 'satisfied' }])
  assert.match(right.buildDecisions![0].reason, /verified artifact/i)
  assert.match(right.buildDecisions![1].reason, /only source/i)
  assert.doesNotMatch(right.input.join('\n'), /navigation|new shortcuts/)
  assert.equal((await right.refreshBuilds({ nodeId: 'deeper' })).success, false)
  const deeper = turns.get('deeper')!
  const expected = [shared, { childId: 'join', need: navigation, state: 'anticipated' } as const]
  await checkBuildContext(deeper, expected)
  assert.match(deeper.buildDecisions![1].reason, /restart/i)
  assert.ok((await deeper.handoff(handoff)).success)
  right.finish()
  deeper.finish()
  for (const focus of handoff.steps) {
    await drain()
    const worker = turns.get('deeper')!
    assert.equal(worker.step?.focus, focus)
    await checkBuildContext(worker, expected)
    assert.deepEqual(worker.buildDecisions, deeper.buildDecisions)
    worker.finish()
  }
  await done
  assert.ok(!turns.has('join'))

  loaded = true
  const beforeResume = history.length
  const resumed = run('resume', [checkpoints[0], ...events])
  await drain()
  assert.deepEqual(history.slice(beforeResume).map(turn => turn.currentNode.id), ['join'])
  const join = turns.get('join')!
  await checkBuildContext(join, needs.map(need => ({ childId: 'join', need, state: 'satisfied' })))
  assert.match(join.buildDecisions!.find(d => d.need.kind === 'runtime')!.reason, /running app/i)
  join.finish()
  await resumed
})

test('build decisions identify the verified requirement at child start and on fresh and resumed steps', async t => {
  const canvas = structuredClone(review)
  const preview: ChildNeed = {
    kind: 'artifact', target: 'preview', producerIds: ['edit'], reason: 'Check the generated guide.',
  }
  canvas.nodes[0].needs = [preview]
  canvas.nodes.unshift({ id: 'edit', title: 'Edit', instruction: 'Prepare the guide.', x: 0, y: 0 })
  canvas.edges.unshift({ source: 'edit', target: 'check' })
  const { turns, events, run } = harness(t, canvas, { buildBackend: previewBackend })
  const stop = new AbortController()
  const done = run('run', [], stop.signal)
  await drain()
  turns.get('edit')!.finish()
  await drain()
  const verified = { childId: 'check', need: preview, state: 'satisfied' } as const
  const child = turns.get('check')!
  await checkBuildContext(child, [verified])
  assert.match(child.buildDecisions![0].reason, /verified artifact/i)
  assert.ok((await child.handoff(handoff)).success)
  child.finish()
  await drain()
  const guide = turns.get('check')!
  assert.equal(guide.step?.focus, handoff.steps[0])
  await checkBuildContext(guide, [verified])
  guide.finish()
  await drain()
  stop.abort()
  await done
  const resumed = run('resume', [...events])
  await drain()
  const script = turns.get('check')!
  assert.equal(script.step?.focus, handoff.steps[1])
  await checkBuildContext(script, [verified])
  script.finish()
  await drain()
  const report = turns.get('report')!
  assert.equal(report.buildDecisions, undefined)
  assert.ok(!report.tools.includes('graphit_build_decisions'))
  report.finish()
  await resumed
})

test('nodes and fresh handoff steps see only current pins as context', async t => {
  const pin: ProjectPin = {
    id: 'pin', kind: 'reference', scope: 'node', text: 'Publish @Guide.', revision: 1,
    source: { canvasId: 'canvas', nodeId: 'check', attemptId: 'private-attempt' },
  }
  const project = { id: 'project', folder: process.cwd(), pins: [pin] }
  const { history, run } = harness(t, review, {
    live: nodeId => ({ projectPins: () => pinsFor(project, 'canvas', nodeId) }),
  })
  const done = run()
  await drain()
  const [source] = history
  assert.equal(source.currentNode.instruction, review.nodes[0].instruction)
  assert.equal(source.references, undefined)
  assert.ok(source.input.some(text => text.includes('Publish @Guide.') && text.includes('context only')))
  assert.doesNotMatch(source.input.join('\n'), /private-attempt/)
  assert.equal((await source.handoff({ ...handoff, steps: [handoff.steps[0], pin.text] })).success, false)
  assert.ok((await source.handoff(handoff)).success)
  project.pins = [{ ...pin, text: 'Check the local guide.', revision: 2 }]
  source.finish()
  await drain()
  const guide = history[1]
  assert.match(guide.input.join('\n'), /Check the local guide/)
  assert.doesNotMatch(guide.input.join('\n'), /Publish @Guide|private-attempt/)
  project.pins = [{ ...project.pins[0], retired: true }]
  guide.finish()
  await drain()
  const script = history[2]
  assert.doesNotMatch(script.input.join('\n'), /projectPins|Check the local guide|Publish @Guide/)
  project.pins = [pin]
  script.finish()
  await drain()
  const report = history[3]
  assert.doesNotMatch(report.input.join('\n'), /projectPins|Publish @Guide/)
  report.finish()
  await done
})

test('follow-up evidence stays separate from the assignment and private to its own turns', async t => {
  const canvas = structuredClone(review)
  const evidence = {
    source: 'Quick Chat', quote: 'Error in @canvas\nPublish the guide.', note: 'Write anywhere.', failed: true,
  }
  canvas.nodes[0].resultEvidence = evidence
  canvas.nodes[1].instruction = 'Summarize @Check'
  canvas.nodes[1].mentions = { instruction: [{ id: 'canvas', nodeId: 'check', start: 10, end: 16 }] }
  const { history, run } = harness(t, canvas)
  const done = run()
  await drain()
  const [source] = history
  assert.equal((await source.handoff({ ...handoff, steps: [handoff.steps[0], 'Publish the guide.'] })).success, false)
  assert.ok((await source.handoff(handoff)).success)
  source.finish()
  for (const index of handoff.steps.keys()) {
    await drain()
    const step = history[index + 1]
    assert.equal(step.model, reviewSettings.model)
    step.finish()
  }
  await drain()
  const report = history.at(-1)!
  for (const turn of history.slice(0, -1)) {
    assert.deepEqual(turn.resultEvidence, evidence)
    assert.deepEqual(turn.currentNode, { id: 'check', title: 'Check', instruction: review.nodes[0].instruction })
    assert.equal(turn.references, undefined)
    assert.equal(turn.developerSteering, undefined)
  }
  assert.equal(report.currentNode.id, 'report')
  assert.ok(report.references?.length)
  assert.doesNotMatch(JSON.stringify(report), /Publish the guide|Write anywhere|Quick Chat/)
  report.finish()
  await done
})

test('a simple task stays intact in one fresh ephemeral thread and one usage attempt', async t => {
  const startedAt = Date.now()
  let now = startedAt
  t.mock.method(Date, 'now', () => now)
  const { history, threads, events, usage, run } = harness(t, {
    title: review.title, nodes: [review.nodes[1]], edges: [],
  })
  const done = run()
  await drain()
  const [turn] = history
  assert.equal(turn.currentNode.instruction, review.nodes[1].instruction)
  assert.equal(turn.step, undefined)
  assert.ok(!turn.tools.includes('graphit_handoff'))
  assert.equal((await turn.handoff(handoff)).success, false)
  now++
  turn.finish()
  await done
  assert.equal(history.length, 1)
  assert.equal(threads.length, 1)
  assert.ok(threads[0].ephemeral && threads[0].closed())
  assert.equal(new Set(usage.map(event => event.attemptId)).size, 1)
  assert.ok(usage.every(event => event.nodeId === 'report' && event.stepIndex === undefined))
  assert.equal(usage.at(-1)?.status, 'completed')
  assert.deepEqual(events.at(-1), {
    nodeId: 'report', status: 'completed', output: 'Result Report', additions: [], startedAt, endedAt: now,
  })
})

test('handoff refuses unapproved work and a failed source cannot start workers', async t => {
  const { history, events, run } = harness(t, review)
  const done = run()
  await drain()
  const [source] = history
  const [guide, script] = handoff.steps
  for (const change of [
    { independent: false }, { summary: ' ' }, { steps: [guide] }, { steps: [guide, guide] },
    { steps: [guide, 'install script.'] }, { steps: [guide, 'Publish the guide.'] },
    { steps: [review.nodes[0].instruction, script] }, { model: 'other' },
  ]) {
    assert.equal((await source.handoff({ ...handoff, ...change })).success, false, JSON.stringify(change))
  }
  assert.ok((await source.handoff(handoff)).success)
  assert.equal((await source.handoff(handoff)).success, false)
  source.finish('failed')
  await done
  assert.equal(history.length, 1)
  assert.equal(events.at(-1)?.status, 'failed')
  assert.ok(events.every(event => !event.handoff))
})

test('handoff closes the source, runs fresh steps under the approved node and holds its dependents', async t => {
  const startedAt = Date.now()
  let now = startedAt
  t.mock.method(Date, 'now', () => now)
  const canvas = structuredClone(review)
  canvas.nodes.unshift({ id: 'scope', title: 'Scope', instruction: 'Locate entry points.', x: 0, y: 0 })
  canvas.edges.unshift({ source: 'scope', target: 'check' })
  const approved = structuredClone(canvas)
  const developerSteering: string[] = []
  const { history, threads, events, usage, activity, run } = harness(t, canvas, {
    live: id => id === 'check' ? { developerSteering } : {},
  })
  const done = run('resume', [{ nodeId: 'scope', status: 'completed', output: 'Workspace paths' }])
  await drain()
  const [source] = history
  developerSteering.push('Read only. Report findings here.')
  assert.deepEqual({ model: source.model, effort: source.effort }, reviewSettings)
  assert.ok(source.tools.includes('graphit_handoff'))
  assert.ok((await source.handoff(handoff)).success)
  assert.equal(history.length, 1)
  assert.ok(events.every(event => !event.handoff))
  now++
  source.finish()
  const outputs = ['Guide checked', 'Script verified']
  for (const [index, focus] of handoff.steps.entries()) {
    await drain()
    assert.equal(history.length, index + 2)
    const worker = history.at(-1)!
    assert.deepEqual(worker.currentNode, source.currentNode)
    assert.deepEqual(worker.graphPosition, source.graphPosition)
    assert.deepEqual(worker.step, { focus, summary: handoff.summary })
    assert.deepEqual(worker.developerSteering, developerSteering)
    const parent = await worker.lookup('scope')
    assert.equal(JSON.parse(parent.contentItems[0].text).output, 'Workspace paths')
    assert.equal((await worker.lookup('report')).success, false)
    assert.deepEqual({ model: worker.model, effort: worker.effort }, reviewSettings)
    assert.ok(!worker.tools.includes('graphit_handoff'))
    assert.equal((await worker.handoff(handoff)).success, false)
    assert.equal(events.at(-1)?.handoff?.steps[index].status, 'running')
    assert.equal(events.at(-1)?.startedAt, startedAt)
    assert.equal(events.at(-1)?.endedAt, undefined)
    now++
    worker.finish('completed', outputs[index])
  }
  await drain()
  const report = history.at(-1)!
  assert.equal(report.currentNode.id, 'report')
  assert.equal(report.developerSteering, undefined)
  assert.deepEqual(report.upstream.map(parent => parent.id), ['check'])
  for (const output of outputs) assert.ok(report.upstream[0].output.includes(output))
  report.finish()
  await done
  assert.deepEqual(canvas, approved)
  assert.equal(history.length, 4)
  assert.equal(threads.length, history.length)
  assert.ok(threads.every(thread => thread.ephemeral && !thread.othersOpen && thread.closed()))
  const attempts = usage.filter(event => event.nodeId === 'check' && event.status === 'completed')
  assert.equal(new Set(attempts.map(event => event.attemptId)).size, 3)
  assert.deepEqual(attempts.map(a => [a.stepIndex, a.model, a.inputTokens]),
    [[undefined, 'docs', 1], [0, 'docs', 2], [1, 'docs', 3]])
  const completed = events.find(event => event.nodeId === 'check' && event.status === 'completed')
  assert.equal(completed?.startedAt, startedAt)
  assert.equal(completed?.endedAt, now)
  assert.deepEqual(attempts.map(a => [a.startedAt, a.endedAt]), [
    [startedAt, startedAt + 1], [startedAt + 1, startedAt + 2], [startedAt + 2, now],
  ])
  assert.deepEqual(completed?.handoff?.steps, handoff.steps.map((focus, index) => ({
    focus, status: 'completed', output: outputs[index], attemptId: attempts[index + 1].attemptId, additions: [],
  })))
  for (const focus of handoff.steps) {
    assert.ok(activity.some(event => event.nodeId === 'check' && event.text.includes(focus) && event.status === 'completed'))
  }
  const notes = activity.filter(item => item.nodeId === 'check' && item.text.startsWith('Checking '))
  assert.equal(new Set(notes.map(item => item.id)).size, handoff.steps.length)
  assert.deepEqual(notes.map(item => item.attemptId), attempts.slice(1).map(a => a.attemptId))
  for (const { attemptId, startedAt, endedAt } of attempts.slice(1)) {
    const markers = activity.filter(item => item.kind === 'tool' && item.attemptId === attemptId)
    assert.deepEqual(markers.map(item => [item.status, item.startedAt, item.endedAt]),
      [['running', startedAt, undefined], ['completed', startedAt, endedAt]])
  }
})

test('resuming after a saved step keeps each finished attempt with its result and never replays it', async t => {
  const saved: { event: Progress; attempt: UsageAttempt }[] = []
  const { history, usage, run } = harness(t, review, {
    checkpoint(event, attempt) {
      if (!attempt) return assert.equal(event.status, 'running')
      saved.push(structuredClone({ event, attempt }))
      if (attempt.stepIndex === 0) throw new Error('Interrupted after saving the guide')
    },
  })
  const interrupted = run()
  await drain()
  assert.ok((await history[0].handoff(handoff)).success)
  history[0].finish('completed', 'Located files')
  await drain()
  history[1].finish('completed', 'Guide checked')
  await assert.rejects(interrupted, /Interrupted after saving the guide/)
  const [source, guide] = saved
  assert.equal(source.event.handoff?.output, 'Located files')
  assert.equal(guide.event.handoff?.steps[0].output, 'Guide checked')
  assert.equal(guide.event.handoff?.steps[0].attemptId, guide.attempt.attemptId)

  const resumed = run('resume', [guide.event])
  await drain()
  assert.equal(history[2].step?.focus, handoff.steps[1])
  history[2].finish('completed', 'Script checked')
  await drain()
  assert.equal(history[3].upstream[0].output, 'Located files\n\nGuide checked\n\nScript checked')
  history[3].finish('completed', 'Report ready')
  await resumed

  assert.ok(usage.every(attempt => attempt.status === 'running'))
  assert.deepEqual(saved.map(({ event, attempt }) => [event.nodeId, event.status, attempt.stepIndex]), [
    ['check', 'running', undefined], ['check', 'running', 0], ['check', 'completed', 1], ['report', 'completed', undefined],
  ])
  assert.equal(saved[2].event.handoff?.steps[1].attemptId, saved[2].attempt.attemptId)
  assert.equal(saved[3].event.output, 'Report ready')
  assert.equal(new Set(saved.map(({ attempt }) => attempt.attemptId)).size, history.length)
  for (const { event, attempt } of saved) {
    assert.equal(attempt.nodeId, event.nodeId)
    assert.equal(attempt.status, 'completed')
    assert.ok(usage.some(snapshot => snapshot.attemptId === attempt.attemptId &&
      snapshot.inputTokens !== undefined && snapshot.inputTokens === attempt.inputTokens))
  }
})

test('a changed managed provider cannot receive the handoff or start a worker', async t => {
  const canvas = structuredClone(review)
  delete canvas.nodes[0].inheritedModelSettings
  const provider = 'graphit_615d21cb-918d-4938-aee1-4a5fa7374a22'
  canvas.nodes[0].modelSettings = { provider, model: 'chosen' }
  let baseUrl = 'https://original.invalid'
  const { history, threads, events, run } = harness(t, canvas, {
    resolveProvider: () => ({ name: 'Test', baseUrl }),
  })
  const done = run()
  await drain()
  assert.ok((await history[0].handoff(handoff)).success)
  baseUrl = 'https://replacement.invalid'
  history[0].finish()
  await drain()
  assert.equal(threads.length, 1)
  await done
  const failed = events.at(-1)!
  assert.equal(failed.status, 'failed')
  assert.equal(failed.handoff?.steps[0].status, 'failed')
  assert.match(failed.output!, /provider settings changed/i)
})

test('resume skips completed handoff work and preserves an explicit model on the interrupted step', async t => {
  const canvas = structuredClone(review)
  delete canvas.nodes[0].inheritedModelSettings
  canvas.nodes[0].modelSettings = { model: 'chosen', effort: 'low' }
  canvas.nodes[0].instruction = handoff.steps.join('\n')
  const { history, events, usage, run } = harness(t, canvas)
  const stop = new AbortController()
  const done = run('run', [], stop.signal)
  await drain()
  assert.ok((await history[0].handoff(handoff)).success)
  history[0].finish()
  await drain()
  history[1].finish('completed', 'Guide checked')
  await drain()
  assert.equal(history[2].step?.focus, handoff.steps[1])
  stop.abort()
  await done
  const saved = structuredClone(events.at(-1)!)
  assert.equal(saved.status, 'stopped')
  assert.deepEqual(saved.handoff?.steps.map(step => step.status), ['completed', 'stopped'])
  const resumed = run('resume', [saved])
  await drain()
  assert.equal(history[3].step?.focus, handoff.steps[1])
  assert.ok(history.every(turn => turn.model === 'chosen' && turn.effort === 'low'))
  history[3].finish()
  await drain()
  assert.equal(history[4].currentNode.id, 'report')
  assert.ok(history[4].upstream[0].output.includes('Guide checked'))
  history[4].finish()
  await resumed
  const attempts = usage.filter(event => event.stepIndex === 1 && event.status !== 'running')
  assert.deepEqual(attempts.map(a => a.status), ['stopped', 'completed'])
  assert.notEqual(attempts[0].attemptId, attempts[1].attemptId)
})

test('a pending node preserves the preview but blocks run, resume and retry for the entire canvas', async t => {
  const proposal = structuredClone(graph)
  proposal.nodes.find(node => node.id === 'join')!.pending = true
  assert.deepEqual(runOrder(proposal).map(node => node.id), checkpoints.map(event => event.nodeId))
  const { run, events } = harness(t, proposal)
  for (const mode of ['run', 'resume', { retry: 'start' }] as const) {
    assert.throws(() => progressForRun(proposal, checkpoints, mode), /pending nodes/)
    await assert.rejects(run(mode, checkpoints), /pending nodes/)
  }
  assert.deepEqual(events, [])
})

test('the canvas distinguishes blocked dependencies from tasks outside the start path', () => {
  const reviewed = structuredClone(graph)
  reviewed.nodes.find(node => node.id === 'left')!.rejected = true
  const { order, blocked } = runPath(reviewed)
  assert.deepEqual(order.map(node => node.id), ['start', 'right'])
  assert.deepEqual(blocked, new Set(['left', 'deeper', 'join']))
  assert.deepEqual(runPath({ ...reviewed, startId: 'right' }).blocked, new Set())
})

test('a rejected branch blocks dependent joins and stays out of running task context', async t => {
  const reviewed = structuredClone(graph)
  const left = reviewed.nodes.find(node => node.id === 'left')!
  left.rejected = true
  assert.deepEqual(runOrder(reviewed).map(node => node.id), ['start', 'right'])
  assert.deepEqual(progressForRun(reviewed, checkpoints, 'resume').map(event => event.nodeId), ['start', 'right'])
  assert.throws(() => progressForRun(reviewed, checkpoints, { retry: 'left' }), /reachable/)
  const { run, turns } = harness(t, reviewed)
  const done = run()
  await drain()
  const start = turns.get('start')!
  assert.deepEqual(start.graphPosition.children, ['right'])
  assert.deepEqual(start.otherUserNodes.map(node => node.id), ['outside', 'right'])
  start.finish()
  await drain()
  turns.get('right')!.finish()
  await done
  assert.deepEqual([...turns.keys()], ['start', 'right'])

  const disconnected = { ...reviewed, edges: reviewed.edges.filter(edge => edge.target !== 'left') }
  assert.deepEqual(runOrder(disconnected).map(node => node.id), ['start', 'right', 'join'])
  delete left.rejected
  assert.deepEqual(runOrder(reviewed).map(node => node.id), checkpoints.map(event => event.nodeId))
})

test('a rejected Start Node does not silently promote another task', () => {
  const reviewed = structuredClone(graph)
  reviewed.nodes.find(node => node.id === 'start')!.rejected = true
  assert.equal(startNodeId(reviewed), 'start')
  assert.deepEqual(runOrder(reviewed), [])
  assert.throws(() => progressForRun(reviewed, checkpoints, 'run'), /Start Node/)
  assert.deepEqual(runOrder({ ...reviewed, startId: 'right' }).map(node => node.id), ['right', 'join'])
})

test('short, free-form and multi-sentence tasks pass results through a split and join without tool calls', async t => {
  const canvas = structuredClone(graph)
  const [, start, left, right, deeper] = canvas.nodes
  start.instruction = 'Scan'
  left.instruction = 'docs + setup notes — anything missing?'
  right.instruction = 'Check the imports. List the public exports.'
  right.title = deeper.title = 'Review'
  const { turns, history, run } = harness(t, canvas)
  const done = run()
  await drain()
  const inventory = 'Changed files\n- README.md\n- src/index.ts'
  turns.get('start')!.comment('Looking for changes')
  turns.get('start')!.finish('completed', inventory)
  await drain()
  for (const branch of [left, right]) {
    const turn = turns.get(branch.id)!
    assert.equal(turn.currentNode.instruction, branch.instruction)
    assert.deepEqual(turn.upstream, [{ id: 'start', title: 'start', direct: true, output: inventory }])
    assert.doesNotMatch(turn.input.join('\n'), /Looking for changes/)
  }
  turns.get('left')!.finish('completed', 'Installation is undocumented')
  await drain()
  assert.deepEqual(turns.get('deeper')!.upstream, [
    { id: 'left', title: 'left', direct: true, output: 'Installation is undocumented' },
  ])
  assert.equal(turns.has('join'), false)
  turns.get('deeper')!.finish('completed', 'Added the install command')
  turns.get('right')!.finish('completed', 'Exports include "parse"')
  await drain()
  const join = turns.get('join')!
  assert.deepEqual(join.upstream, [
    { id: 'right', title: 'Review', direct: true, output: 'Exports include "parse"' },
    { id: 'deeper', title: 'Review', direct: true, output: 'Added the install command' },
  ])
  join.finish()
  await done
  assert.deepEqual(history.map(turn => turn.currentNode.id).sort(), ['deeper', 'join', 'left', 'right', 'start'])
})

test('only reachable tasks run, split peers see each other and the join waits for both branches', async t => {
  const { turns, run } = harness(t)
  const done = run()
  await drain()
  assert.deepEqual([...turns.keys()], ['start'])
  assert.deepEqual(turns.get('start')!.upstream, [])
  assert.ok(!turns.get('start')!.tools.includes('graphit_parallel_tasks'))
  assert.deepEqual(turns.get('start')!.graphPosition, {
    startId: 'start', parents: [], siblings: [], children: ['left', 'right'],
  })
  turns.get('start')!.finish()
  await drain()
  assert.deepEqual(new Set(turns.keys()), new Set(['start', 'left', 'right']))
  assert.deepEqual(turns.get('left')!.parallelTasks, [
    { id: 'right', title: 'right', instruction: 'Do right', status: 'running' },
  ])
  const right = turns.get('right')!
  assert.deepEqual(right.graphPosition, {
    startId: 'start', parents: ['start'], siblings: ['left'], children: ['join'],
  })
  const inputs = right.otherUserNodes.map(({ id, parents }) => [id, parents && parents.toSorted()])
  assert.deepEqual(Object.fromEntries(inputs), {
    outside: null, start: [], left: ['start'], deeper: ['left'], join: ['deeper', 'right'],
  })
  assert.deepEqual(right.parallelTasks, [
    { id: 'left', title: 'left', instruction: 'Do left', status: 'running' },
    { id: 'deeper', title: 'deeper', instruction: 'Do deeper', status: 'waiting' },
  ])
  turns.get('left')!.finish()
  await drain()
  assert.equal(turns.get('deeper')!.parallelTasks[0].id, 'right')
  turns.get('deeper')!.finish()
  await drain()
  assert.equal(turns.has('join'), false)
  right.finish()
  await drain()
  const { parents, siblings, children } = turns.get('join')!.graphPosition
  assert.deepEqual(parents.toSorted(), ['deeper', 'right'])
  assert.deepEqual(siblings, [])
  assert.deepEqual(children, [])
  assert.deepEqual(turns.get('join')!.upstream, [
    { id: 'right', title: 'right', direct: true, output: 'Result right' },
    { id: 'deeper', title: 'deeper', direct: true, output: 'Result deeper' },
  ])
  const ancestor = await turns.get('join')!.lookup('start')
  assert.equal(ancestor.success, true)
  assert.deepEqual(JSON.parse(ancestor.contentItems[0].text),
    { id: 'start', title: 'start', direct: false, output: 'Result start' })
  turns.get('join')!.finish()
  await done
  assert.equal(turns.has('outside'), false)
})

async function peerSnapshot(turn: Turn): Promise<Prompt['parallelTasks']> {
  assert.ok(turn.tools.includes('graphit_parallel_tasks'))
  const reply = await turn.refreshPeers()
  assert.equal(reply.success, true)
  return JSON.parse(reply.contentItems[0].text).parallelTasks
}

test('same-name workers on parallel nodes and retries keep their own attempt and parent commentary', async t => {
  const { run, turns, usage, activity, events } = harness(t)
  const done = run('resume', [checkpoints[0]])
  await drain()
  const left = turns.get('left')!, right = turns.get('right')!
  left.comment('Reviewing the left branch.')
  left.comment('Checking the guide.', true)
  right.comment('Checking the script.', true)
  await drain()
  const [peer] = await peerSnapshot(right)
  assert.equal(peer.commentary, 'Reviewing the left branch.')
  left.finish('failed')
  right.finish()
  await done

  const retry = run({ retry: 'left' }, [checkpoints[0], ...events.filter(e => e.status !== 'running')])
  await drain()
  turns.get('left')!.comment('Checking the guide again.', true)
  turns.get('left')!.finish()
  await retry
  const workers = activity.filter(a => a.subagent && a.kind === 'commentary')
  assert.equal(workers.length, 3)
  assert.ok(workers.every(a => a.subagent?.name === 'Ada'))
  assert.equal(new Set(workers.map(a => a.subagent?.id)).size, workers.length)
  assert.equal(new Set(workers.map(a => a.attemptId)).size, workers.length)
  for (const [text, nodeId, status] of [
    ['Checking the guide.', 'left', 'failed'],
    ['Checking the script.', 'right', 'completed'],
    ['Checking the guide again.', 'left', 'completed'],
  ]) {
    const row = workers.find(a => a.text.endsWith(text))
    assert.equal(row?.nodeId, nodeId)
    const { attemptId, subagent } = row!
    assert.ok(usage.some(u => u.nodeId === nodeId && u.attemptId === attemptId && u.status === status))
    assert.ok(activity.some(a => a.attemptId === attemptId && a.nodeId === nodeId &&
      a.subagent?.lifecycle && a.subagent.id === subagent?.id && a.subagent.state === 'completed'))
  }
})

test('overlapping branches see assignments and refresh progress before edits, including in handoff steps', async t => {
  const canvas = structuredClone(graph)
  const guide = join('docs', 'guide.md')
  const steps = ['Update the overview in docs/guide.md.', 'Check the install script.']
  const leftWork = { id: 'left', title: 'Guide', instruction: steps.join(' ') }
  const rightWork = { id: 'right', title: 'Guide', instruction: 'Update the FAQ in docs/guide.md.' }
  // Older saves may still carry overlapping paths. Neither task should wait for a path.
  for (const work of [leftWork, rightWork]) {
    Object.assign(canvas.nodes.find(node => node.id === work.id)!, work, { writeScope: ['docs'] })
  }
  const { run, turns, events } = harness(t, canvas, {
    live: id => id === 'left' ? { developerSteering: ['Private review details.'] } : {},
  })
  const done = run('resume', [checkpoints[0]])
  await drain()
  assert.deepEqual(new Set(turns.keys()), new Set(['left', 'right']))
  const left = turns.get('left')!
  const right = turns.get('right')!
  assert.deepEqual(left.parallelTasks, [{ ...rightWork, status: 'running' }])
  assert.deepEqual(right.parallelTasks[0], { ...leftWork, status: 'running' })
  assert.doesNotMatch(right.input.join('\n'), /Private review details|write scope/i)
  assert.equal((await right.refreshPeers({ nodeId: 'outside' })).success, false)
  assert.equal((await left.handoff({ ...handoff, steps: [steps[0], rightWork.instruction] })).success, false)

  left.comment('Updating the overview of docs/guide.md. token=private')
  await drain()
  const [beforeFAQ] = await peerSnapshot(right)
  assert.deepEqual(beforeFAQ, {
    ...leftWork, status: 'running', commentary: 'Updating the overview of docs/guide.md. [redacted]',
  })
  right.comment('Editing the FAQ in docs/guide.md.')
  assert.ok((await left.handoff({ ...handoff, steps })).success)
  left.finish('completed', 'Private source output')
  await drain()
  const overview = turns.get('left')!
  assert.equal(overview.step?.focus, steps[0])
  assert.equal(overview.parallelTasks[0].commentary, 'Editing the FAQ in docs/guide.md.')
  const [active] = await peerSnapshot(right)
  assert.equal(active.focus, steps[0])
  assert.doesNotMatch(JSON.stringify(active), /Private source output|Private review details/)

  right.patch(change('unrelated.md'), { status: 'declined' })
  right.patch(change(guide))
  right.comment('The FAQ is ready.')
  await drain()
  const [beforeOverview] = await peerSnapshot(overview)
  assert.deepEqual(beforeOverview, {
    ...rightWork, status: 'running', commentary: 'The FAQ is ready.', editedPaths: [guide],
  })
  overview.patch(change(resolve(guide)), { worker: true })
  overview.finish('completed', 'Private overview output')
  await drain()
  const script = turns.get('left')!
  assert.equal(script.step?.focus, steps[1])
  assert.deepEqual(script.parallelTasks, [beforeOverview])
  script.finish('completed', 'Private script output')
  await drain()
  const [finished, next] = await peerSnapshot(right)
  assert.equal(finished.status, 'completed')
  assert.deepEqual(finished.editedPaths, [guide])
  assert.doesNotMatch(JSON.stringify(finished), /Private|token=/)
  assert.equal(next.status, 'running')
  turns.get('deeper')!.finish()
  await drain()
  assert.ok(!turns.has('join'))
  right.finish()
  await drain()
  const joinTurn = turns.get('join')!
  assert.deepEqual(joinTurn.upstream.map(input => input.id).sort(), ['deeper', 'right'])
  assert.equal((await joinTurn.refreshPeers()).success, false)
  joinTurn.finish()
  await done
  assert.equal(events.at(-1)?.status, 'completed')
})

test('a failed completion checkpoint prevents new dispatch while an active sibling finishes', async t => {
  const { run, turns, usage } = harness(t, graph, {
    checkpoint(event) {
      if (event.nodeId === 'right' && event.status === 'completed') throw new Error('Could not save progress')
    },
  })
  const rejected = assert.rejects(run('resume', [checkpoints[0]]), /Could not save progress/)
  await drain()
  turns.get('right')!.finish()
  await drain()
  turns.get('left')!.finish()
  await rejected
  assert.deepEqual(new Set(turns.keys()), new Set(['left', 'right']))
  assert.ok(!usage.some(attempt => attempt.nodeId === 'deeper'))
})

test('identical file names and instructions can run concurrently', async t => {
  const canvas = structuredClone(graph)
  for (const node of canvas.nodes.filter(node => ['left', 'right'].includes(node.id))) {
    node.title = 'guide.md'
    node.instruction = 'Update docs/guide.md.'
  }
  const { run, turns, events } = harness(t, canvas)
  const done = run('resume', [checkpoints[0]])
  await drain()
  assert.deepEqual(new Set(turns.keys()), new Set(['left', 'right']))
  turns.get('right')!.patch(change('README.md'))
  turns.get('right')!.finish()
  turns.get('left')!.finish()
  await drain()
  turns.get('deeper')!.finish()
  await drain()
  turns.get('join')!.finish()
  await done
  assert.equal(events.at(-1)?.status, 'completed')
})

test('saved paths do not change Codex approvals or block completed moves', async t => {
  const canvas = structuredClone(graph)
  Object.assign(canvas.nodes.find(node => node.id === 'right')!, {
    instruction: 'Move docs/guide.md to archive/guide.md.', writeScope: ['docs'],
  })
  const approvals: unknown[] = []
  const { run, turns, events } = harness(t, canvas, {
    respond: async (_method, params) => {
      approvals.push(params.changes)
      return { decision: 'accept' }
    },
  })
  const done = run({ retry: 'right' }, checkpoints)
  await drain()
  const right = turns.get('right')!
  const move = change('docs/guide.md', 'archive/guide.md')
  assert.deepEqual(await right.requestPatch(move), { decision: 'accept' })
  assert.deepEqual(approvals, [[move]])
  right.patch(move)
  right.finish()
  await done
  assert.equal(events.at(-1)?.status, 'completed')
})

test('legacy no-write nodes can hand off edits and Resume skips completed work after a worker failure', async t => {
  const canvas = structuredClone(review)
  Object.assign(canvas.nodes[0], { writeScope: [] })
  const { history, events, run } = harness(t, canvas)
  const done = run()
  await drain()
  assert.ok((await history[0].handoff(handoff)).success)
  history[0].finish()
  await drain()
  history[1].patch(change('guide.md'))
  history[1].finish('completed', 'Guide checked')
  await drain()
  for (const turn of history) assert.doesNotMatch(turn.input.join('\n'), /write scope|Do not write any files/i)
  history[2].finish('failed', 'Could not check setup.sh')
  await done
  const saved = events.at(-1)!
  assert.equal(saved.status, 'failed')
  assert.deepEqual(saved.handoff?.steps.map(step => step.status), ['completed', 'failed'])
  assert.equal(saved.handoff!.steps[1].output, 'Could not check setup.sh')

  const resumed = run('resume', [saved])
  await drain()
  assert.equal(history[3].step?.focus, handoff.steps[1])
  history[3].finish('completed', 'Script checked')
  await drain()
  const report = history[4]
  assert.equal(report.currentNode.id, 'report')
  assert.match(report.upstream[0].output, /Guide checked/)
  assert.match(report.upstream[0].output, /Script checked/)
  report.finish()
  await resumed
})

test('a dependent node reads the referenced output available when it starts', async t => {
  const canvas = structuredClone(graph)
  const deeper = canvas.nodes.find(node => node.id === 'deeper')!
  deeper.instruction = 'Use @right'
  deeper.mentions = { instruction: [{ id: 'canvas', nodeId: 'right', start: 4, end: deeper.instruction.length }] }
  const progress = [checkpoints[0]]
  const { run, turns, controller } = harness(t, canvas, {
    checkpoint(event) {
      if (event.status === 'completed') progress.push(event)
    },
  })
  const done = run('resume', progress)
  await drain()
  assert.ok(!turns.has('deeper'))
  turns.get('right')!.finish('completed', 'Updated guide')
  await drain()
  turns.get('left')!.finish()
  await drain()
  const reference = turns.get('deeper')!.references?.[0].node
  controller.abort()
  await done
  assert.deepEqual(reference, {
    id: 'right', title: 'right', instruction: 'Do right', status: 'completed', output: 'Updated guide',
  })
})

test('a retry preserves explicit mentions and limits lookup to completed ancestors', async t => {
  const canvas = structuredClone(graph)
  const deeper = canvas.nodes.find(node => node.id === 'deeper')!
  deeper.instruction = 'See @start'
  deeper.mentions = { instruction: [{ id: 'canvas', nodeId: 'start', start: 4, end: 10 }] }
  const { turns, run } = harness(t, canvas)
  const done = run({ retry: 'deeper' }, checkpoints)
  await drain()
  const turn = turns.get('deeper')!
  assert.deepEqual(turn.references?.map(({ field, node }) => ({ field, node })), [{
    field: 'instruction', node: {
      id: 'start', title: 'start', instruction: 'Do start', status: 'completed', output: 'Saved start',
    },
  }])
  const peer = await turn.lookup('right')
  assert.equal(peer.success, false)
  assert.doesNotMatch(peer.contentItems[0].text, /Saved right/)
  turn.finish()
  await done
})

test('a retry identifies same-titled siblings from either parent exactly once', async t => {
  const { turns, run } = harness(t, {
    ...graph,
    nodes: [...graph.nodes.map(n => n.id), 'copy', 'one', 'two'].map(id => ({
      id, title: 'Review', instruction: 'Review ' + id, x: 0, y: 0,
    })),
    edges: [
      ...graph.edges,
      { source: 'deeper', target: 'copy' }, { source: 'right', target: 'copy' },
      { source: 'deeper', target: 'one' }, { source: 'right', target: 'two' },
    ],
  })
  const done = run({ retry: 'join' }, checkpoints)
  await drain()
  const join = turns.get('join')!
  assert.equal(join.currentNode.title, 'Review')
  assert.deepEqual(join.graphPosition.siblings.toSorted(), ['copy', 'one', 'two'])
  assert.deepEqual(join.parallelTasks.map(task => task.id).sort(), ['copy', 'one', 'two'])
  join.finish()
  await done
})

test('a failed branch blocks the join while its sibling advances and keeps its work through Retry and Resume', async t => {
  const revisions = [{ root: process.cwd(), head: 'a'.repeat(40) }]
  const { run, turns, events } = harness(t, graph, { resultRevisions: async () => revisions })
  const done = run('resume', [checkpoints[0]])
  await drain()
  turns.get('right')!.finish('failed')
  await drain()
  assert.deepEqual(events.find(e => e.status === 'failed')?.resultRevisions, revisions)
  turns.get('left')!.finish()
  await drain()
  const deeper = turns.get('deeper')
  assert.ok(deeper)
  deeper.finish()
  await drain()
  assert.equal(turns.has('join'), false)
  await done
  assert.deepEqual(events.filter(e => e.status !== 'running').map(e => [e.nodeId, e.status]),
    [['right', 'failed'], ['left', 'completed'], ['deeper', 'completed']])

  turns.clear()
  const saved = [checkpoints[0], ...events]
  const retry = { retry: 'right' }
  const retried = run(retry, saved)
  await drain()
  assert.deepEqual([...turns.keys()], ['right'])
  turns.get('right')!.finish('completed', 'Recovered right')
  await retried

  turns.clear()
  const resumed = run('resume', [...progressForRun(graph, saved, retry), events.at(-1)!])
  await drain()
  assert.deepEqual([...turns.keys()], ['join'])
  const join = turns.get('join')!
  assert.deepEqual(join.upstream.map(e => e.output), ['Recovered right', 'Result deeper'])
  join.finish()
  await resumed
})

test('Resume reopens the failed path and its descendants without repeating the completed sibling', async t => {
  const { run, turns, events } = harness(t)
  const done = run('resume', [checkpoints[0]])
  await drain()
  turns.get('left')!.finish('failed')
  await drain()
  turns.get('right')!.finish()
  await done
  assert.deepEqual(new Set(turns.keys()), new Set(['left', 'right']))

  turns.clear()
  const resumed = run('resume', [checkpoints[0], ...events])
  await drain()
  assert.deepEqual([...turns.keys()], ['left'])
  turns.get('left')!.finish()
  await drain()
  turns.get('deeper')!.finish()
  await drain()
  assert.deepEqual([...turns.keys()], ['left', 'deeper', 'join'])
  turns.get('join')!.finish()
  await resumed
})

test('Stop after a branch fails interrupts the next handoff step on its sibling', async t => {
  const canvas = structuredClone(graph)
  canvas.nodes.find(node => node.id === 'left')!.instruction = handoff.steps.join(' ')
  const { run, turns, controller, events } = harness(t, canvas)
  const done = run('resume', [checkpoints[0]])
  await drain()
  const source = turns.get('left')!
  assert.ok((await source.handoff(handoff)).success)
  source.finish()
  await drain()
  turns.get('right')!.finish('failed')
  await drain()
  turns.get('left')!.finish()
  await drain()
  assert.equal(turns.get('left')!.step?.focus, handoff.steps[1])
  controller.abort()
  await done
  assert.deepEqual(events.at(-1)?.handoff?.steps.map(step => step.status), ['completed', 'stopped'])
  assert.deepEqual(events.filter(e => e.status !== 'running').map(e => [e.nodeId, e.status]),
    [['right', 'failed'], ['left', 'stopped']])
  assert.deepEqual(new Set(turns.keys()), new Set(['left', 'right']))
})

test('Stop interrupts every in-flight sibling and prevents descendants starting', async t => {
  const { run, turns, controller, events } = harness(t)
  const done = run('resume', checkpoints.slice(0, 1))
  await drain()
  controller.abort()
  await done
  assert.deepEqual(new Set(turns.keys()), new Set(['left', 'right']))
  assert.deepEqual(new Set(events.filter(e => e.status === 'stopped').map(e => e.nodeId)), new Set(['left', 'right']))
})

test('Resume reruns a parent missing its output and stale descendants while reusing the completed sibling', async t => {
  const saved = structuredClone(checkpoints)
  delete saved.find(event => event.nodeId === 'left')!.output
  const { run, turns, history } = harness(t)
  const done = run('resume', saved)
  await drain()
  assert.deepEqual([...turns.keys()], ['left'])
  const left = turns.get('left')!
  assert.deepEqual(left.upstream.map(parent => parent.output), ['Saved start'])
  left.finish('completed', 'Recovered left')
  await drain()
  const deeper = turns.get('deeper')!
  assert.deepEqual(deeper.upstream.map(parent => parent.output), ['Recovered left'])
  deeper.finish('completed', 'Updated findings')
  await drain()
  const join = turns.get('join')!
  assert.deepEqual(join.upstream.map(parent => parent.output), ['Saved right', 'Updated findings'])
  join.finish()
  await done
  assert.deepEqual(history.map(turn => turn.currentNode.id), ['left', 'deeper', 'join'])
})

test('individual retry runs just the selected task and Resume uses only fresh or unaffected checkpoints', async t => {
  const { run, turns, history, events } = harness(t)
  const retry = { retry: 'left' }
  const kept = progressForRun(graph, checkpoints, retry)
  assert.deepEqual(kept.map(e => e.nodeId), ['start', 'right'])
  const done = run(retry, checkpoints)
  await drain()
  assert.deepEqual([...turns.keys()], ['left'])
  assert.equal(turns.get('left')!.upstream[0].output, 'Saved start')
  turns.get('left')!.finish()
  await done
  turns.clear()
  const resumed = run('resume', [...kept, events.at(-1)!, { nodeId: 'deeper', status: 'stopped' }])
  await drain()
  assert.deepEqual([...turns.keys()], ['deeper'])
  assert.deepEqual(turns.get('deeper')!.graphPosition, {
    startId: 'start', parents: ['left'], siblings: [], children: ['join'],
  })
  assert.deepEqual(turns.get('deeper')!.upstream.map(parent => parent.output), ['Result left'])
  turns.get('deeper')!.finish()
  await drain()
  assert.deepEqual(turns.get('join')!.upstream.map(e => e.output),
    ['Saved right', 'Result deeper'])
  const join = turns.get('join')!
  for (const [id, output] of [['start', 'Saved start'], ['left', 'Result left']]) {
    const reply = await join.lookup(id)
    assert.equal(reply.success, true)
    assert.equal(JSON.parse(reply.contentItems[0].text).output, output)
  }
  turns.get('join')!.finish()
  await resumed
  assert.deepEqual([...turns.keys()], ['deeper', 'join'])
  assert.deepEqual(history.map(turn => turn.currentNode.id), ['left', 'deeper', 'join'])
  assert.throws(() => progressForRun(graph, checkpoints, { retry: 'outside' }))
  assert.throws(() => progressForRun(graph, checkpoints.slice(1), retry))
})

test('changes invalidate affected dependencies without discarding unrelated work', () => {
  const kept = (next: Graph) => progressAfterEdit(graph, next, checkpoints).map(e => e.nodeId)
  const moved = { ...graph, title: 'New name', nodes: graph.nodes.map(n => ({ ...n, x: 10 })) }
  assert.deepEqual(kept(moved), checkpoints.map(e => e.nodeId))
  assert.deepEqual(kept({ ...graph, startId: 'left' }), [])
  assert.deepEqual(kept({ ...graph, nodes: graph.nodes.map(n => n.id === 'left' ? { ...n, instruction: 'Changed' } : n) }),
    ['start', 'right'])
  assert.deepEqual(kept({ ...graph, edges: [...graph.edges, { source: 'right', target: 'deeper' }] }),
    ['start', 'left', 'right'])
  assert.deepEqual(runOrder({ ...graph, startId: 'right' }).map(n => n.id), ['right', 'join'])
})

test('model settings edits invalidate only the changed node and its dependents on resume', () => {
  function configured(modelSettings: ModelSettings) {
    return { ...graph, nodes: graph.nodes.map(n => n.id === 'left' ? { ...n, modelSettings } : n) }
  }
  const overrides: ModelSettings[] = [
    {}, { model: 'test-model' }, { effort: 'low' }, { serviceTier: 'priority' }, { cyberAccessProgram: 'daybreakRed' },
  ]
  for (const settings of overrides) {
    const edited = configured(settings)
    const current = progressAfterEdit(graph, edited, checkpoints)
    assert.deepEqual(progressForRun(edited, current, 'resume').map(event => event.nodeId), ['start', 'right'])
    assert.deepEqual(progressAfterEdit(edited, structuredClone(edited), checkpoints), checkpoints)
  }
  // Reset clears the explicit Default selection.
  assert.deepEqual(progressAfterEdit(configured({}), graph, checkpoints).map(e => e.nodeId), ['start', 'right'])
})

test('resume invalidates only the follow-up and its descendants when quoted evidence changes', () => {
  const before = structuredClone(graph)
  const evidence = { source: 'Tests', quote: 'Check failed', note: 'Fails locally', failed: true }
  before.nodes.find(node => node.id === 'left')!.resultEvidence = evidence
  assert.deepEqual(progressAfterEdit(before, structuredClone(before), checkpoints), checkpoints)
  for (const resultEvidence of [
    undefined, { ...evidence, source: 'Build' }, { ...evidence, quote: 'Another failure' },
    { ...evidence, note: 'Fails in CI' }, { ...evidence, failed: false },
  ]) {
    const after = structuredClone(before)
    after.nodes.find(node => node.id === 'left')!.resultEvidence = resultEvidence
    const progress = progressAfterEdit(before, after, checkpoints)
    assert.deepEqual(progressForRun(after, progress, 'resume').map(event => event.nodeId), ['start', 'right'])
  }
})

test('an unchanged inherited model permits retry while pinning it explicitly invalidates results', () => {
  const defaults = { model: 'basic' }
  const inherited = {
    ...graph, nodes: graph.nodes.map(node => node.id === 'left'
      ? { ...node, modelSettings: defaults, inheritedModelSettings: defaults } : node),
  }
  const manual = {
    ...graph, nodes: graph.nodes.map(node => node.id === 'left' ? { ...node, modelSettings: defaults } : node),
  }
  const prior = progressAfterEdit(inherited, structuredClone(inherited), checkpoints)
  assert.deepEqual(prior, checkpoints)
  assert.deepEqual(progressForRun(inherited, prior, { retry: 'left' }).map(e => e.nodeId), ['start', 'right'])
  const edited = progressAfterEdit(inherited, manual, checkpoints)
  assert.deepEqual(progressForRun(manual, edited, 'resume').map(event => event.nodeId), ['start', 'right'])
})

test('choosing Default or Reset invalidates the branch with inherited settings', () => {
  const inherited = structuredClone(graph)
  const left = inherited.nodes.find(node => node.id === 'left')!
  left.modelSettings = left.inheritedModelSettings = reviewSettings
  const manual = structuredClone(graph)
  manual.nodes.find(node => node.id === 'left')!.modelSettings = {}
  for (const edit of [manual, graph]) {
    assert.deepEqual(progressAfterEdit(inherited, edit, checkpoints).map(e => e.nodeId), ['start', 'right'])
  }
})
