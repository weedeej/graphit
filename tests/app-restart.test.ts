// node_modules/.bin/esbuild tests/app-restart.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { withAdditions } from '../src/additions'
import { appRestartAfterEdit, appRestartIntent, setAppRestart } from '../src/app-restart'
import { insertMention } from '../src/canvas-mentions'
import { checkGraph } from '../src/graph-store'
import { LibraryStore } from '../src/library'
import { progressAfterEdit } from '../src/plan'
import { example, type Step } from '../src/shared'

const request = 'Restart Graphit and continue.'
const possible = 'Restart Graphit if necessary.'
const suggestion = { id: 'update', title: 'Update', instruction: request }
const proposal = { title: 'Update', nodes: [suggestion], edges: [] }

function setup(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-app-restart-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const open = () => new LibraryStore(profile, profile)
  const store = open()
  return { profile, store, open, id: store.data.activeId, projectId: store.data.projects[0].id }
}

function editPrompt(step: Step, instruction: string) {
  return appRestartAfterEdit(step, { ...step, instruction })
}

test('restart choices are optional booleans on reviewed tasks only', () => {
  checkGraph(example)
  for (const fields of [
    ...[null, 1, 'false', [], { state: 'requested' }].map(restartApp => ({ restartApp })),
    { restartApp: true, pending: true }, { restartApp: true, rejected: true },
    { restartApp: true, additionOf: 'files' },
  ]) {
    const nodes = example.nodes.map(node => node.id === 'docs' ? { ...node, ...fields } : node)
    assert.throws(() => checkGraph({ ...example, nodes }), /Invalid Graphit graph/)
  }
})

test('editing the instruction updates its restart request independently of the checkbox', () => {
  const task = example.nodes[0]
  const conditional = editPrompt(task, possible)
  assert.deepEqual(appRestartIntent(conditional), { state: 'possible', source: 'prompt' })
  const manual = setAppRestart(conditional, true)
  assert.deepEqual(appRestartIntent(manual), { state: 'requested', source: 'manual' })
  const both = editPrompt(manual, request)
  assert.deepEqual(appRestartIntent(both), { state: 'requested', source: 'both' })
  const cleared = editPrompt(both, task.instruction)
  assert.deepEqual(appRestartIntent(cleared), { state: 'requested', source: 'manual' })
  assert.deepEqual(appRestartIntent(setAppRestart(cleared, false)), { state: 'none' })
  assert.deepEqual(appRestartIntent(setAppRestart(both, false)), { state: 'none' })
  const direct = editPrompt(task, request)
  assert.deepEqual(appRestartIntent(direct), { state: 'requested', source: 'prompt' })
  assert.deepEqual(appRestartIntent(editPrompt(direct, task.instruction)), { state: 'none' })
})

test('generated cards and canvas mention labels cannot request a restart', () => {
  const graph = withAdditions(example, 'files', [{ title: 'Review', description: request }])
  assert.deepEqual(appRestartIntent(graph.nodes.at(-1)!), { state: 'none' })
  const { draft } = insertMention({ text: '@', mentions: [] }, 0, 1, 'result', 'Review. ' + request)
  const task = { ...example.nodes[0], instruction: draft.text, mentions: { instruction: draft.mentions } }
  assert.deepEqual(appRestartIntent(task), { state: 'none' })
  const direct = editPrompt(task, draft.text + '\n' + request)
  assert.deepEqual(appRestartIntent(direct), { state: 'requested', source: 'prompt' })
})

test('reopening keeps each restart source and cancellation alongside the original canvas and model settings', t => {
  const { store, open, id } = setup(t)
  const graph = structuredClone(example)
  const [manual, direct, both, cancelled] = graph.nodes
  graph.startId = manual.id
  manual.modelSettings = { model: 'selected', effort: 'high', serviceTier: 'priority' }
  manual.writeScope = ['docs']
  manual.context = { excludeEvidence: true }
  both.modelSettings = both.inheritedModelSettings = { model: 'inherited', effort: 'low' }
  direct.instruction = both.instruction = cancelled.instruction = request
  cancelled.needs = [{ kind: 'source', producerIds: [direct.id], reason: 'Read the changes.' }]
  const expected = structuredClone(graph)
  expected.nodes[0].restartApp = expected.nodes[2].restartApp = true
  expected.nodes[3].restartApp = false
  store.edit(id, { ...graph, nodes: [
    setAppRestart(manual, true), direct, setAppRestart(both, true), setAppRestart(cancelled, false),
  ] })

  const restored = open().canvas(id).graph
  assert.deepEqual(restored, expected)
  assert.deepEqual(restored.nodes.map(appRestartIntent), [
    { state: 'requested', source: 'manual' }, { state: 'requested', source: 'prompt' },
    { state: 'requested', source: 'both' }, { state: 'none' },
  ])
  const off = restored.nodes[3]
  const renamed = appRestartAfterEdit(off, { ...off, title: 'Review changes' })
  assert.deepEqual(appRestartIntent(renamed), { state: 'none' })
  const appended = editPrompt(renamed, request + '\nCheck the changes.')
  assert.deepEqual(appRestartIntent(appended), { state: 'none' })
  const replaced = editPrompt(renamed, 'Review the changes.')
  assert.deepEqual(appRestartIntent(editPrompt(replaced, request)), { state: 'requested', source: 'prompt' })
})

test('changing a restart choice invalidates only that task and its dependents', () => {
  const results = example.nodes.map(({ id }) => ({ nodeId: id, status: 'completed' as const, output: id }))
  const graph = structuredClone(example)
  graph.nodes[1] = setAppRestart(graph.nodes[1], true)
  for (const [before, after] of [[example, graph], [graph, example]]) {
    assert.deepEqual(progressAfterEdit(before, after, results).map(p => p.nodeId), ['files', 'structure'])
  }
})

test('accepting and editing a peer proposal cannot silently authorize a desktop restart', t => {
  const { store, open, projectId } = setup(t)
  assert.throws(() => store.proposeCanvas(projectId, { ...proposal, nodes: [{ ...suggestion, restartApp: true }] }))
  const { id, graph } = store.proposeCanvas(projectId, proposal)
  const [pending] = graph.nodes
  assert.deepEqual(appRestartIntent(pending), { state: 'none' })
  assert.throws(() => store.edit(id, { ...graph, nodes: [{ ...pending, restartApp: true }] }))
  store.reviewCanvas(id, 'reject')
  assert.deepEqual(appRestartIntent(store.canvas(id).graph.nodes[0]), { state: 'none' })
  const accepted = store.reviewCanvas(id, 'accept', pending.id).graph
  assert.deepEqual(appRestartIntent(accepted.nodes[0]), { state: 'none' })
  const stripped = structuredClone(accepted)
  delete stripped.nodes[0].peerRestart
  assert.throws(() => store.edit(id, stripped))
  const edited = editPrompt(accepted.nodes[0], request + '\nCheck the changes.')
  store.edit(id, { ...accepted, nodes: [edited] })
  const reopened = open()
  const [saved] = reopened.canvas(id).graph.nodes
  assert.deepEqual(appRestartIntent(saved), { state: 'none' })
  assert.deepEqual(appRestartIntent(setAppRestart(saved, true)), { state: 'requested', source: 'manual' })
  reopened.edit(id, accepted)
  assert.deepEqual(appRestartIntent(reopened.canvas(id).graph.nodes[0]), { state: 'none' })
  const rewritten = editPrompt(saved, 'Check the changes.')
  assert.deepEqual(appRestartIntent(editPrompt(rewritten, request)), { state: 'requested', source: 'prompt' })
})

test('older accepted peer instructions remain inert after reopening until a user requests a restart', t => {
  const { profile, store, open, projectId } = setup(t)
  const { id } = store.proposeCanvas(projectId, proposal)
  const accepted = store.reviewCanvas(id, 'accept')
  const completed = { nodeId: accepted.graph.nodes[0].id, status: 'completed' as const, output: 'Updated.' }
  store.begin(id, 'run')
  store.checkpoint(id, completed)
  store.interrupt(id)
  // Old canvases saved the proposal in version history but no origin on the approved node.
  const legacy = structuredClone(store.canvas(id))
  delete legacy.graph.nodes[0].peerRestart
  delete legacy.run!.graph.nodes[0].peerRestart
  writeFileSync(join(profile, 'canvases', id, 'canvas.json'), JSON.stringify(legacy))

  const reopened = open()
  const { graph, progress, run } = reopened.canvas(id)
  assert.deepEqual(progress, [completed])
  assert.deepEqual(appRestartIntent(run!.graph.nodes[0]), { state: 'none' })
  const [peer] = graph.nodes
  assert.equal(peer.instruction, request)
  assert.deepEqual(appRestartIntent(peer), { state: 'none' })
  reopened.edit(id, { ...graph, nodes: [setAppRestart(peer, true)] })
  const manuallyEnabled = open()
  const [checked] = manuallyEnabled.canvas(id).graph.nodes
  assert.deepEqual(appRestartIntent(checked), { state: 'requested', source: 'manual' })
  const cleared = editPrompt(setAppRestart(checked, false), 'Read the changes.')
  manuallyEnabled.edit(id, { ...graph, nodes: [cleared] })
  manuallyEnabled.edit(id, { ...graph, nodes: [editPrompt(cleared, 'Please relaunch Graphit.')] })
  assert.deepEqual(appRestartIntent(open().canvas(id).graph.nodes[0]), { state: 'requested', source: 'prompt' })
})

test('a follow-up can request a restart through the user instruction, never the attached result', t => {
  const { store, open, projectId } = setup(t)
  const evidence = { source: 'Quick Chat', quote: request }
  const quoted = store.proposeFollowUp(projectId, 'Review the result.', evidence)
  const direct = store.proposeFollowUp(projectId, request, evidence)
  store.reviewCanvas(quoted.id, 'accept')
  store.reviewCanvas(direct.id, 'accept')
  const restored = open()
  assert.deepEqual(appRestartIntent(restored.canvas(quoted.id).graph.nodes[0]), { state: 'none' })
  assert.deepEqual(appRestartIntent(restored.canvas(direct.id).graph.nodes[0]), { state: 'requested', source: 'prompt' })
})
