// node_modules/.bin/esbuild tests/build-publication.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { BuildDecision } from '../src/build-needs'
import { LibraryStore } from '../src/library'
import { buildDecisionsFor } from '../src/shared'
import { example } from './example.mjs'
import { assertUnavailableCanvas } from './unavailable-canvas'

const runtime = { kind: 'runtime' as const, target: 'preview', producerIds: ['files'], reason: 'Exercise the preview.' }
const artifact = { kind: 'artifact' as const, target: 'guide', producerIds: ['files'], reason: 'Review the guide.' }
const build = { target: 'desktop', inputKey: 'snapshot', path: 'interim', capabilities: ['preview'], packaged: false }
const confirmed: BuildDecision = { childId: 'docs', need: runtime, state: 'confirmed', reason: 'Replacement verified.', build }
const satisfied: BuildDecision = { childId: 'structure', need: artifact, state: 'satisfied', reason: 'Guide verified.', build }

function setup(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-build-publication-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const open = () => new LibraryStore(profile)
  const store = open()
  const { id } = store.newCanvas(store.openProject(profile).project.id)
  const canvas = store.canvas(id)
  const graph = structuredClone(example)
  graph.nodes.find(n => n.id === 'docs')!.needs = [runtime]
  graph.nodes.find(n => n.id === 'structure')!.needs = [artifact]
  store.edit(id, graph)
  store.begin(id, 'run')
  const { dispatchId } = canvas.run!
  const publish = (decisions: BuildDecision[]) => store.publishBuildDecisions(id, dispatchId, decisions)
  return { store, canvas, id, open, publish, profile, path: join(profile, 'canvases', id, 'canvas.json') }
}

test('the shared snapshot reaches the producer and each affected child before dispatch', t => {
  const { store, canvas, id, publish } = setup(t)
  const decisions: BuildDecision[] = [
    { childId: 'docs', need: runtime, state: 'anticipated', reason: 'Preview is missing.' },
    { childId: 'structure', need: artifact, state: 'build', reason: 'Wait for the source.' },
  ]
  publish(structuredClone(decisions))
  assert.deepEqual(canvas.progress, [])
  const connected = structuredClone(store.data).canvases.find(c => c.id === id)!
  assert.deepEqual(buildDecisionsFor(connected, 'files'), decisions)
  assert.deepEqual(buildDecisionsFor(connected, 'docs'), [decisions[0]])
  assert.deepEqual(buildDecisionsFor(connected, 'structure'), [decisions[1]])
  assert.deepEqual(buildDecisionsFor(connected, 'overview'), [])
  store.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Ready.' })
  const replacement = structuredClone([confirmed, satisfied])
  publish(replacement)
  replacement[0].reason = 'Changed after publication'
  assert.deepEqual(buildDecisionsFor(canvas, 'files'), [confirmed, satisfied])
  assert.deepEqual(buildDecisionsFor(connected, 'files'), decisions)
})

test('settled evidence survives reopening and layout edits, then follows the affected dependencies', t => {
  const { store, id, publish, open } = setup(t)
  store.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Ready.' })
  const failure: BuildDecision = { childId: 'structure', need: artifact, state: 'failed', reason: 'Guide unavailable.' }
  publish([confirmed, failure])
  store.interrupt(id)
  const restored = open()
  const canvas = restored.canvas(id)
  const moved = structuredClone(canvas.graph)
  moved.nodes[0].x++
  restored.edit(id, moved)
  assert.deepEqual(buildDecisionsFor(canvas, 'files'), [confirmed, failure])
  const revised = structuredClone(moved)
  revised.nodes.find(n => n.id === 'docs')!.needs = [{ ...runtime, target: 'new preview' }]
  restored.edit(id, revised)
  assert.deepEqual(buildDecisionsFor(canvas, 'files'), [failure])
  const changed = structuredClone(revised)
  changed.nodes.find(n => n.id === 'files')!.instruction = 'Prepare different inputs.'
  restored.edit(id, changed)
  assert.deepEqual(buildDecisionsFor(open().canvas(id), 'files'), [])
})

test('interrupted checks, Stop and late callbacks never carry a decision into a new dispatch', t => {
  const { store, id, canvas, open, publish } = setup(t)
  store.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Ready.' })
  publish([
    { childId: 'docs', need: runtime, state: 'anticipated', reason: 'Preview not loaded.' },
    { childId: 'structure', need: artifact, state: 'building', reason: 'Verifying the guide.' },
  ])
  assert.deepEqual(buildDecisionsFor(open().canvas(id), 'files'), [])
  publish([confirmed])
  store.stop(id)
  publish([confirmed])
  assert.deepEqual(buildDecisionsFor(canvas, 'files'), [])
  store.begin(id, 'resume')
  publish([confirmed])
  assert.deepEqual(buildDecisionsFor(canvas, 'files'), [])
  store.publishBuildDecisions(id, canvas.run!.dispatchId, [satisfied])
  store.interrupt(id)
  assert.deepEqual(buildDecisionsFor(canvas, 'files'), [satisfied])
  store.begin(id, 'resume')
  assert.deepEqual(buildDecisionsFor(canvas, 'files'), [])
})

test('project declarations survive interruption without making a running agent wait for a runtime', t => {
  const { store, id, publish, open } = setup(t)
  const needs: BuildDecision[] = [
    { childId: 'docs', need: runtime, state: 'declared', reason: 'Check the preview.' },
    { childId: 'structure', need: artifact, state: 'declared', reason: 'Inspect the guide.' },
  ]
  publish(needs)
  store.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Ready.' })
  store.checkpoint(id, { nodeId: 'docs', status: 'running' })
  const restored = open().canvas(id)
  assert.equal(restored.run?.status, 'interrupted')
  assert.equal(restored.run?.nodes.find(n => n.nodeId === 'docs')?.status, 'stopped')
  assert.deepEqual(buildDecisionsFor(restored, 'files'), needs)
})

test('a saved decision cannot claim an undeclared need or readiness without matching evidence', t => {
  const { store, id, canvas, path, profile, publish } = setup(t)
  assert.throws(() => publish([confirmed]), /Invalid build decision/)
  store.checkpoint(id, { nodeId: 'files', status: 'completed', output: 'Ready.' })
  for (const decision of [
    { ...confirmed, childId: 'overview' },
    { ...confirmed, need: { ...runtime, target: 'another capability' } },
    { ...confirmed, reason: '' },
    { ...confirmed, state: 'declared' },
    { ...confirmed, build: { ...build, capabilities: ['unrelated'] } },
    { ...satisfied, build: undefined },
  ]) {
    writeFileSync(path, JSON.stringify({ ...canvas, run: { ...canvas.run, buildDecisions: [decision] } }))
    assertUnavailableCanvas(profile, id)
  }
})
