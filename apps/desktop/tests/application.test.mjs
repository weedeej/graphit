// node tests/application.test.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'

// Exercise the process owner without a window. Only the Codex executable is replaced.
const { outputFiles } = await build({
  entryPoints: ['src/application.ts'], bundle: true, platform: 'node', write: false,
  define: { 'process.env.GRAPHIT_CODEX': 'process.execPath' },
})
const service = {}
compileFunction(outputFiles[0].text, ['module', 'require'])(service, createRequire(import.meta.url))
const { createApplication } = service.exports
const commonTools = [
  'graphit_add_node', 'graphit_canvas_progress', 'graphit_connect_nodes', 'graphit_disconnect_nodes', 'graphit_edit_node',
  'graphit_move_nodes', 'graphit_propose_canvas', 'graphit_remove_nodes', 'graphit_request_user_input', 'graphit_steer_node',
]

async function appServer(withWorkers) {
  const input = require('node:readline').createInterface({ input: process.stdin })
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = 'thread', turnId = 'turn'
  const event = (method, data, id) => send({ method, id, params: { threadId, turnId, ...data } })
  let page, structured
  for await (const line of input) {
    const { method, id, params, result } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'thread/start') {
      require('node:fs').writeFileSync('tools.json', JSON.stringify(params.dynamicTools.map(tool => tool.name)))
      send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    } else if (method === 'turn/start') {
      structured = !!params.outputSchema
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      if (withWorkers) {
        event('item/started', { item: { type: 'commandExecution', id: 'cmd', command: 'git status' } })
        for (const worker of ['alice', 'bob']) {
          event('item/completed', { item: { id: worker, type: 'subAgentActivity',
            kind: 'started', agentThreadId: worker, agentPath: '/root/review' } })
          send({ method: 'turn/started', params: { threadId: worker, turn: { id: 'child', status: 'inProgress' } } })
          const source = { threadId: worker, turnId: 'child' }
          event('item/started', { ...source, item: { type: 'agentMessage', id: 'note', phase: 'commentary' } })
          event('item/agentMessage/delta', { ...source, itemId: 'note', delta: 'Checking the draft.' })
        }
      }
      event('item/tool/requestUserInput', { questions: [{ id: 'page', question: 'Which page?' }] }, 'question')
    } else if (id === 'question') {
      page = result.answers.page.answers[0]
      event('item/commandExecution/requestApproval', { command: 'git status' }, 'approval')
    } else if (id === 'approval') {
      const output = page + ': ' + result.decision
      const text = structured ? JSON.stringify({ status: 'completed', output, additions: [] }) : output
      event('item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text } })
      event('turn/completed', { turn: { id: turnId, status: 'completed' } })
    } else send({ id, result: {} })
  }
}

async function fixture(t, updates, withWorkers = false) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-application-')))
  const userData = join(root, 'profile'), sourceRoot = join(root, 'project')
  mkdirSync(userData)
  mkdirSync(sourceRoot)
  writeFileSync(join(sourceRoot, 'app-server'), '(' + appServer.toString() + ')(' + withWorkers + ')')
  const open = () => createApplication({ userData, sourceRoot, updates, safeStorage: { isEncryptionAvailable: () => false } })
  let application = open()
  function restart() {
    application.shutdown()
    application = open()
    return application
  }
  t.after(async () => {
    application.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 10 })
  })
  const { project } = await application.desktop.openProject(sourceRoot)
  await application.desktop.newCanvas(project.id)
  const saved = id => JSON.parse(readFileSync(join(userData, 'canvases', id, 'canvas.json'), 'utf8'))
  const registrations = join(sourceRoot, 'tools.json')
  const tools = () => existsSync(registrations) ? JSON.parse(readFileSync(registrations, 'utf8')).sort() : undefined
  return { application, restart, root, saved, tools }
}

test('desktop run timing and same-name worker logs survive stop, resume and reopen', async t => {
  const { application: { desktop }, saved, restart } = await fixture(t, undefined, true)
  const { canvases: [{ graph, id }] } = desktop.snapshot()
  graph.nodes[0].instruction = 'Check the draft.'
  const pending = () => desktop.snapshot().live.prompts[0]
  const activity = new Map()
  let start, progress
  desktop.subscribe((channel, event) => {
    if (channel === 'run-started') start = event
    if (channel === 'progress') progress = event
    if (channel === 'activity') activity.set(event.id, event)
  })
  const workers = () => [...activity.values()].filter(row => row.subagent?.lifecycle)
  for (const mode of ['run', 'resume']) {
    const result = desktop.run(graph, id, mode)
    await t.waitFor(() => assert.equal(pending()?.canvasId, id), { timeout: 30_000 })
    const question = pending()
    const live = [...activity.values()].filter(row => row.attemptId === question.attemptId)
    const agents = live.filter(row => row.subagent?.lifecycle)
    assert.deepEqual(agents.map(row => row.subagent.name), ['review', 'review'])
    assert.ok(agents.every(row => row.subagent.streaming && row.subagent.state === 'running'))
    assert.deepEqual(live.filter(row => row.kind === 'commentary').map(row => row.subagent.id),
      agents.map(row => row.subagent.id))
    assert.equal(start.startedAt, saved(id).run.startedAt)
    assert.ok(start.startedAt <= progress.startedAt && progress.endedAt === undefined)
    const tool = live.find(row => row.kind === 'tool' && !row.subagent)
    for (const row of [...agents, tool]) {
      assert.ok(row.startedAt >= progress.startedAt && row.endedAt === undefined)
    }
    if (mode === 'run') await desktop.stop(id)
    else {
      await desktop.answerPrompt(question.id, question.attemptId, { action: 'send', values: { page: 'Contact' } })
      await t.waitFor(() => assert.equal(pending()?.prompt.title, 'Allow command?'), { timeout: 30_000 })
      await desktop.answerPrompt(pending().id, pending().attemptId, { action: 'decline', values: {} })
    }
    const run = await result
    assert.equal(run.status, mode === 'run' ? 'stopped' : 'completed')
    assert.equal(run.dispatchId, start.dispatchId)
    assert.ok(progress.endedAt <= run.endedAt)
    for (const row of [...agents, tool]) {
      const final = activity.get(row.id)
      assert.equal(final.startedAt, row.startedAt)
      assert.ok(final.endedAt >= row.startedAt && final.endedAt <= run.endedAt)
    }
    assert.ok(workers().every(row => !row.subagent.streaming && row.subagent.state === 'stopped'))
    assert.deepEqual(saved(id).activity, JSON.parse(JSON.stringify([...activity.values()])))
  }
  assert.equal(new Set(workers().map(row => row.subagent.id)).size, 4)
  const persisted = saved(id)
  const reopened = restart().desktop.snapshot().canvases[0]
  assert.deepEqual(reopened.activity, persisted.activity)
  assert.equal(reopened.run.endedAt, persisted.run.endedAt)
  assert.equal(reopened.progress[0].endedAt, progress.endedAt)
})

test('Updates leave a live canvas and its pending decision intact, even with its tab closed', async t => {
  const offer = { currentVersion: '1.0.0', availableVersion: '1.0.1' }
  const { application: { desktop } } = await fixture(t, {
    currentVersion: offer.currentVersion, check: async () => offer,
    confirm: async () => assert.fail('A live run must block setup before confirmation'),
  })
  const { activeId, projects: [project] } = desktop.snapshot()
  const { id, graph } = await desktop.newCanvas(project.id)
  graph.nodes[0].instruction = 'Draft a page.'
  const run = desktop.run(graph, id, 'run')
  await t.waitFor(() => assert.ok(desktop.snapshot().live.prompts.length))
  await desktop.setTabs([activeId], activeId)
  const { live } = desktop.snapshot()
  const { availableVersion } = await desktop.checkForUpdates()
  await assert.rejects(desktop.installUpdate(availableVersion), /wait for runs/)
  assert.deepEqual(desktop.snapshot().live, live)
  await desktop.stop(id)
  assert.equal((await run).status, 'stopped')
})

test('opening an empty project keeps the current tabs and restores the folder without creating a canvas', async t => {
  const { application: { desktop, external }, root, restart } = await fixture(t)
  const folder = join(root, 'empty')
  const before = desktop.snapshot()
  const events = []
  desktop.subscribe((...event) => events.push(event))
  for (const caller of [desktop, external]) {
    await assert.rejects(caller.openProject(folder), /Project folder unavailable/)
  }
  assert.deepEqual(desktop.snapshot(), before)
  assert.deepEqual(events, [])

  mkdirSync(folder)
  const opened = await external.openProject(folder)
  assert.equal(opened.project.folder, folder)
  assert.equal(opened.canvas, null)
  assert.deepEqual(events, [['project-opened', opened]])
  const expected = { ...before, projects: [...before.projects, opened.project] }
  assert.deepEqual(desktop.snapshot(), expected)
  const restored = restart()
  assert.deepEqual(restored.desktop.snapshot(), expected)
  assert.deepEqual(await restored.desktop.openProject(folder), opened)
  assert.deepEqual(restored.external.snapshot(), expected)
})

test('external and desktop edits use the same saved library and reject invalid changes', async t => {
  const { application: { desktop, external }, root, saved } = await fixture(t)
  const { activeId: original } = external.snapshot()
  const folder = join(root, 'other')
  mkdirSync(folder)
  const { project } = await external.openProject(folder)
  const { id, graph } = await external.newCanvas(project.id)
  const opened = await desktop.load()
  assert.equal(opened.activeId, id)
  assert.deepEqual(opened.tabs, [original, id])
  graph.nodes[0].instruction = 'Review the draft.'
  assert.equal(desktop.snapshot().canvases.find(c => c.id === id).graph.nodes[0].instruction, '')
  await external.save(graph, id)
  graph.nodes[0].instruction = 'Unsaved change'
  const copy = (await external.load()).canvases.find(c => c.id === id)
  assert.equal(copy.graph.nodes[0].instruction, 'Review the draft.')
  copy.graph.title = 'Notes'
  assert.equal((await desktop.load()).canvases.find(c => c.id === id).graph.title, '')
  await desktop.save(copy.graph, id)
  for (const caller of [desktop, external]) {
    await assert.rejects(caller.save({ ...graph, title: null }, id), /Invalid Graphit graph/)
    await assert.rejects(caller.setTabs([original], id), /Invalid canvas tabs/)
  }
  assert.deepEqual(saved(id).graph, copy.graph)
  await desktop.setTabs([original], original)
  assert.deepEqual(external.snapshot().tabs, [original])
  const events = []
  desktop.subscribe((...event) => events.push(event))
  const reopened = await external.openProject(folder)
  assert.equal(reopened.canvas.id, id)
  assert.deepEqual(events, [['project-opened', reopened]])
  assert.deepEqual((await desktop.load()).tabs, [original, id])
})

test('older desktop and external graph copies cannot replace newer work or start a worker', async t => {
  const { application: { desktop, external }, saved, tools } = await fixture(t)
  const { activeId: id, tabs } = desktop.snapshot()
  const read = caller => caller.snapshot().canvases.find(canvas => canvas.id === id)
  const older = read(desktop)
  const remote = read(external)
  const current = read(desktop).graph
  current.title = 'Desktop'
  await desktop.save(current, id)
  current.title = 'More typing'
  await desktop.save(current, id)
  older.graph.nodes[0].title = 'Old draft'
  await assert.rejects(desktop.save(older.graph, id), /canvas has changed/)
  await assert.rejects(external.save(remote.graph, id), /canvas has changed/)

  const base = structuredClone(read(desktop))
  const refreshes = []
  desktop.subscribe((event, canvas, change) => {
    if (event === 'canvas-edited' && change === 'refresh') refreshes.push(canvas)
  })
  const latest = read(external).graph
  latest.title = 'External'
  await external.save(latest, id)
  const nodeId = latest.nodes[0].id
  await external.setNodeInputs(id, nodeId, { instruction: 'New instructions.' })
  await external.renameCanvas(id, 'Updated title')
  await external.setModelSettings({ canvasId: id, projectId: base.projectId }, { model: 'next' })
  const expected = saved(id)
  const draft = { ...base.graph, title: 'An edit from another frame' }
  await assert.rejects(desktop.save(draft, id, [], base), /canvas has changed/)
  await assert.rejects(desktop.save(draft, id), /canvas has changed/)
  await assert.rejects(external.save(structuredClone(base.graph), id), /canvas has changed/)
  for (const mode of ['run', 'resume', { retry: nodeId }]) {
    await assert.rejects(desktop.run(draft, id, mode, base), /canvas has changed/)
    await assert.rejects(desktop.run(base.graph, id, mode), /canvas has changed/)
  }
  assert.deepEqual(refreshes.at(-1).graph, expected.graph)
  assert.deepEqual(saved(id), expected)
  assert.deepEqual(desktop.snapshot().tabs, tabs)
  assert.deepEqual(external.snapshot().live.runs, [])
  assert.equal(tools(), undefined)

  const fresh = structuredClone(read(desktop))
  await desktop.save({ ...fresh.graph, title: 'New draft' }, id, fresh.groups, fresh)
  assert.deepEqual(saved(id).graph, { ...expected.graph, title: 'New draft' })
})

test('a reopened profile refuses blind graph replacements and accepts a fresh draft', async t => {
  const { application: { desktop }, restart, saved, tools } = await fixture(t)
  const { canvases: [{ graph, id }] } = desktop.snapshot()
  const latest = { ...graph, title: 'Keep this revision' }
  await desktop.save(latest, id)
  const before = saved(id)
  await assert.rejects(desktop.save(structuredClone(graph), id), /canvas has changed/)
  const reopened = restart()
  for (const caller of [reopened.desktop, reopened.external]) {
    await assert.rejects(caller.save(graph, id), /canvas has changed/)
    await assert.rejects(caller.run(graph, id, 'run'), /canvas has changed/)
  }
  assert.equal(tools(), undefined)
  assert.deepEqual(saved(id), before)
  const current = reopened.external.snapshot().canvases[0].graph
  current.title = 'After reopen'
  await reopened.external.save(current, id)
  assert.deepEqual(saved(id).graph, current)
})

test('stale group and review submissions preserve the latest frames and decisions', async t => {
  const { application: { desktop, external }, saved } = await fixture(t)
  const { projects: [{ id: projectId }] } = desktop.snapshot()
  const { id, graph } = await external.proposeCanvas(projectId, {
    title: 'Draft', nodes: [
      { id: 'write', title: 'Write', instruction: 'Draft a page.' },
      { id: 'check', title: 'Check', instruction: 'Check the draft.' },
    ], edges: [{ source: 'write', target: 'check' }],
  })
  const read = () => desktop.snapshot().canvases.find(canvas => canvas.id === id)
  const pending = read()
  await external.reviewCanvas(id, 'reject', graph.startId)
  await assert.rejects(desktop.reviewCanvas(id, 'accept', graph.startId, pending), /canvas has changed/)
  assert.equal(saved(id).graph.nodes[0].rejected, true)
  const reviewed = await desktop.reviewCanvas(id, 'accept', undefined, read())
  const { groupId } = await external.editGraph(id, { kind: 'group', nodeIds: graph.nodes.map(node => node.id) })
  const grouped = read()
  await external.editGraph(id, { kind: 'collapse', groupId, collapsed: true })
  const latest = saved(id)
  assert.equal(latest.groups[0].collapsed, true)
  await assert.rejects(desktop.save(reviewed.graph, id, [], reviewed), /canvas has changed/)
  await assert.rejects(desktop.setCanvasGroups(id, [], grouped), /canvas has changed/)
  await assert.rejects(desktop.setCanvasGroups(id, []), /canvas has changed/)
  assert.deepEqual(saved(id), latest)
  await desktop.setCanvasGroups(id, [], read())
  assert.deepEqual(saved(id).groups, [])
})

test('external edits respect desktop runs and retire dependent checkpoints on the selected canvas', async t => {
  const { application: { desktop, external }, saved } = await fixture(t)
  const { activeId, projects: [{ id: projectId }] } = desktop.snapshot()
  const { id, graph: { startId } } = await desktop.newCanvas(projectId)
  await desktop.setTabs([activeId], activeId)
  const edits = []
  desktop.subscribe((channel, canvas, change) => {
    if (channel === 'canvas-edited') edits.push({ canvas, change })
  })
  const changeTask = { kind: 'edit', nodeId: startId, instruction: 'Draft a page.' }
  await external.editGraph(id, changeTask)
  const { nodeId } = await external.editGraph(id, {
    kind: 'add', port: { id: startId, outgoing: true }, x: 0, y: 0, instruction: 'Proofread the draft.',
  })
  const graph = saved(id).graph
  assert.deepEqual(graph.edges, [{ source: startId, target: nodeId }])
  const request = desktop.run(graph, id, 'run')
  const pending = () => desktop.snapshot().live.prompts[0]
  await t.waitFor(() => assert.equal(pending()?.nodeId, startId), { timeout: 30_000 })
  const revise = { ...changeTask, instruction: 'Draft another page.' }
  await assert.rejects(external.editGraph(id, revise), /finish running/)
  await assert.rejects(external.reviewCanvas(id, 'reject'), /finish running/)
  const { groupId } = await external.editGraph(id, { kind: 'group', nodeIds: [startId, nodeId] })
  assert.equal(edits.at(-1).change, 'groups')
  assert.equal(edits.at(-1).canvas.groups[0].id, groupId)
  for (const task of [startId, nodeId]) {
    await t.waitFor(() => assert.equal(pending()?.nodeId, task), { timeout: 30_000 })
    const question = pending()
    await desktop.answerPrompt(question.id, question.attemptId, { action: 'send', values: { page: 'Contact' } })
    await t.waitFor(() => assert.equal(pending()?.prompt.title, 'Allow command?'), { timeout: 30_000 })
    await desktop.answerPrompt(pending().id, pending().attemptId, { action: 'decline', values: {} })
  }
  await request
  const completed = saved(id).progress
  assert.deepEqual(completed.map(step => step.status), ['completed', 'completed'])
  await external.editGraph(id, { kind: 'move', positions: [{ nodeId, x: 80, y: 50 }] })
  assert.deepEqual(saved(id).progress, completed)
  await external.editGraph(id, revise)
  assert.deepEqual(saved(id).progress, [])
  assert.deepEqual(saved(id).run.nodes.map(step => step.status), ['stale', 'stale'])
  assert.equal(edits.at(-1).change, 'graph')
  assert.equal(edits.at(-1).canvas.id, id)
  assert.deepEqual(edits.at(-1).canvas.progress, [])
  assert.deepEqual(desktop.snapshot().tabs, [activeId])
  assert.equal(desktop.snapshot().activeId, activeId)
})

test('external proposals require current project access and stay pending until reviewed', async t => {
  const { application: { desktop, external }, saved } = await fixture(t)
  const { activeId, projects: [{ id: projectId }] } = desktop.snapshot()
  const input = {
    title: 'Publish', nodes: [
      { id: 'write', title: 'Write', instruction: 'Draft a page.' },
      { id: 'check', title: 'Check', instruction: 'Proofread the draft.' },
    ], edges: [{ source: 'write', target: 'check' }],
  }
  const events = []
  desktop.subscribe((channel, ...args) => {
    if (channel === 'canvas-proposed' || channel === 'canvas-edited') events.push([channel, ...args])
  })
  await desktop.setModelPreference(projectId, 'lastCanvas', { model: 'draft' })
  let authorized = true
  const revoked = external.proposeCanvas(projectId, input, () => authorized)
  authorized = false
  await assert.rejects(revoked, /unavailable/i)
  assert.deepEqual(events, [])
  assert.deepEqual(desktop.snapshot().tabs, [activeId])
  await desktop.setModelPreference(projectId, 'lastCanvas')
  const proposal = await external.proposeCanvas(projectId, input, id => id === projectId)
  const { id, graph } = proposal
  assert.deepEqual(events, [['canvas-proposed', proposal]])
  assert.equal(desktop.snapshot().activeId, activeId)
  assert.ok(saved(id).graph.nodes.every(node => node.pending))
  await assert.rejects(external.run(graph, id, 'run'), /pending/i)
  await assert.rejects(external.editGraph(id, { kind: 'remove', nodeIds: [graph.startId] }), /pending/i)
  const partial = await external.reviewCanvas(id, 'reject', graph.startId)
  assert.equal(partial.graph.nodes[0].rejected, true)
  assert.equal(partial.graph.nodes[1].pending, true)
  assert.deepEqual(events.at(-1), ['canvas-edited', partial, 'review'])
  const accepted = await external.reviewCanvas(id, 'accept')
  assert.equal(accepted.graph.nodes[0].rejected, true)
  assert.ok(!accepted.graph.nodes.some(node => node.pending))
  assert.deepEqual(events.at(-1), ['canvas-edited', accepted, 'review'])
  await desktop.reviewCanvas(id, 'accept', graph.startId)
  assert.ok(!saved(id).graph.nodes.some(node => node.rejected || node.pending))
})

test('subscribers see completion before a reversal requested by another subscriber', async t => {
  const { application: { desktop, external }, saved } = await fixture(t)
  const { activeId: id } = desktop.snapshot()
  const changes = [], desktopChanges = [], seen = []
  const unsubscribe = external.subscribe((channel, ids, completed) => {
    if (channel !== 'canvas-completion') return
    seen.push([completed, external.snapshot().canvases[0].completed])
    ids.length = 0
    unsubscribe()
    return external.setCanvasCompleted(id, false)
  })
  external.subscribe((channel, ids, completed) => {
    if (channel === 'canvas-completion') changes.push([ids, completed])
  })
  desktop.subscribe((channel, ids, completed) => {
    if (channel === 'canvas-completion') desktopChanges.push([ids, completed])
  })
  await desktop.setCanvasCompleted(id, true)
  await t.waitFor(() => assert.equal(changes.length, 2))
  assert.deepEqual(changes, [[[id], true], [[id], false]])
  assert.deepEqual(desktopChanges, changes)
  assert.deepEqual(seen, [[true, true]])
  assert.equal(saved(id).completed, false)
})

test('the desktop can attach to an external run, enforce its edit lock and stop the same dispatch', async t => {
  const { application, saved, tools } = await fixture(t)
  const { desktop, external } = application
  const { canvases: [{ id, graph: stale }] } = external.snapshot()
  const graph = { title: 'Review', edges: [],
    nodes: [{ id: 'check', title: 'Check', instruction: 'Check the draft.', x: 0, y: 0 }] }
  await desktop.save(graph, id)
  const before = saved(id)
  for (const mode of ['run', 'resume', { retry: stale.nodes[0].id }]) {
    await assert.rejects(external.run(stale, id, mode), /canvas has changed/)
  }
  assert.deepEqual(saved(id), before)
  assert.deepEqual(external.snapshot().live.runs, [])
  assert.equal(tools(), undefined)

  let question
  const disconnect = external.subscribe((channel, requests) => {
    if (channel === 'prompt') question = requests[0]
  })
  const request = external.run(graph, id, 'run')
  await t.waitFor(() => assert.equal(question?.canvasId, id), { timeout: 30_000 })
  disconnect()
  const { live } = application.attachDesktop()
  assert.deepEqual(live, external.snapshot().live)
  assert.deepEqual(tools(), commonTools)
  assert.deepEqual(live.prompts, [question])
  const { dispatchId } = live.runs[0]
  assert.equal(saved(id).run.dispatchId, dispatchId)
  await assert.rejects(desktop.run(graph, id, 'run'), /already running/)
  await assert.rejects(desktop.save({ ...graph, title: 'Edit' }, id), /finish running/)
  const ended = []
  desktop.subscribe((channel, ...args) => {
    if (channel === 'run-ended') ended.push(args)
  })
  const target = { projectId: before.projectId, canvasId: id, runId: saved(id).run.id, dispatchId }
  const current = external.getRun(target)
  assert.equal(current.requests[0].id, question.id)
  const following = external.waitRun(target, { afterRevision: current.revision, signal: t.signal })
  const completion = external.waitRun(target, { signal: t.signal })
  await desktop.stop(id)
  // The checkpoint is saved before the worker releases the canvas for a retry.
  assert.equal(desktop.snapshot().live.runs[0].stopping, true)
  const stopping = external.getRun(target)
  for (const view of [stopping, await following]) {
    assert.equal(view.status, 'running')
    assert.equal(view.stopping, true)
    assert.equal(view.terminal, false)
    assert.deepEqual(view.requests, [])
  }
  const result = await request
  assert.equal(result.dispatchId, dispatchId)
  assert.equal(result.status, 'stopped')
  const finished = await completion
  assert.equal(finished.status, result.status)
  assert.equal(finished.stopping, false)
  assert.equal(finished.terminal, true)
  assert.ok(finished.revision > stopping.revision)
  assert.deepEqual(ended, [[id, dispatchId, undefined, result]])
  assert.equal(saved(id).run.status, 'stopped')
  assert.deepEqual(external.snapshot().live.runs, [])
  assert.deepEqual(desktop.snapshot().live.prompts, [])
})

test('Quick Chat shares ordinary questions while command approvals remain with the desktop', async t => {
  const { application, tools } = await fixture(t)
  const { desktop, external } = application
  const { projects: [{ id: project }] } = application.attachDesktop()
  await external.openChat('chat', project)
  const reply = desktop.sendChat('chat', project, 'Review a page.')
  const pending = () => external.snapshot().live.prompts[0]
  await t.waitFor(() => assert.equal(pending()?.chatId, 'chat'), { timeout: 30_000 })
  assert.deepEqual(tools(), [...commonTools, 'graphit_handoff'].sort())
  await assert.rejects(external.sendChat('chat', project, 'Another page'), /current reply/)
  const question = pending()
  await external.answerQuestion(question.id, question.attemptId, { action: 'send', values: { page: 'Contact' } })
  await t.waitFor(() => assert.equal(pending()?.prompt.title, 'Allow command?'), { timeout: 30_000 })
  const { id, attemptId } = pending()
  assert.equal(external.answerPrompt, undefined)
  await assert.rejects(external.answerQuestion(id, attemptId, { action: 'acceptForSession', values: {} }),
    /must be answered in Graphit/)
  assert.equal(desktop.snapshot().live.prompts[0].id, id)
  await desktop.answerPrompt(id, attemptId, { action: 'decline', values: {} })
  assert.equal(await reply, 'Contact: decline')
  assert.equal(external.snapshot().live.chats[0].turns[0].reply, 'Contact: decline')
  await external.closeChat('chat')
  assert.deepEqual(desktop.snapshot().live.chats, [])
})
