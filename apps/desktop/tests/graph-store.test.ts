// Run from the project root: node_modules/.bin/esbuild tests/graph-store.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { checkGraph, loadGraph, saveGraph } from '../src/graph-store'
import { checkProposalEdit, proposedGraph } from '../src/proposals'
import { validModelPreferences } from '../src/shared'
import { example } from './example.mjs'

test('context persists as selections and rejects extra content or permission fields', t => {
  const profile = mkdtempSync('.graphit-test-')
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const graph = structuredClone(example)
  graph.nodes[3].context = {
    references: [{ id: 'notes', nodeId: 'final' }], detachedMentions: [{ id: 'notes' }],
    excludedPins: ['decision'], excludedParents: ['docs'], includedAncestors: ['files'], excludeEvidence: true,
  }
  saveGraph(profile, graph)
  for (const context of [
    null, [], { writeScope: ['.'] }, { rules: [] }, { excludeEvidence: false }, { references: 'notes' },
    { references: [{ id: 'notes', output: 'copied' }] }, { references: [{ id: 'notes', nodeId: '' }] },
    { detachedMentions: [{ id: 'notes', start: 0 }] }, { excludedPins: ['token=secret'] },
    { excludedParents: [' '] }, { includedAncestors: new Array(1) },
  ]) {
    const nodes = [...graph.nodes.slice(0, 3), { ...graph.nodes[3], context }]
    assert.throws(() => saveGraph(profile, { ...graph, nodes }), /Invalid Graphit graph/)
  }
  assert.deepEqual(loadGraph(profile), graph)
})

test('context stays under developer control during proposal review', () => {
  const context = { references: [{ id: 'notes' }] }
  assert.throws(() => proposedGraph({
    title: 'Review', nodes: [{ id: 'draft', title: 'Review', instruction: 'Read notes', context }], edges: [],
  }), /Invalid canvas proposal fields/)
  const before = structuredClone(example)
  before.nodes[0].pending = true
  const next = structuredClone(before)
  next.nodes[1].context = context
  checkProposalEdit(before, next)
  next.nodes[0].context = context
  assert.throws(() => checkProposalEdit(before, next), /Review pending nodes/)
})

test('follow-up evidence accepts plain quotes and rejects malformed or privileged fields', () => {
  const evidence = { source: 'Quick Chat', quote: '  First line\nSecond line  ' }
  const graph = (resultEvidence: unknown) => ({
    ...example, nodes: [{ ...example.nodes[0], resultEvidence }, ...example.nodes.slice(1)],
  })
  checkGraph(graph(evidence))
  checkGraph(graph({ ...evidence, note: 'Check this', failed: true }))
  for (const invalid of [
    null, [], { ...evidence, source: '' }, { ...evidence, quote: ' ' }, { ...evidence, note: {} },
    { ...evidence, failed: 'yes' }, { ...evidence, writeScope: ['.'] }, { ...evidence, mentions: [] },
  ]) assert.throws(() => checkGraph(graph(invalid)), /Invalid Graphit graph/)
})

test('each change saves the previous canvas and keeps the latest canvas current', (t) => {
  const root = mkdtempSync('.graphit-test-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'new')
  const versions = join(profile, 'versions')
  const snapshots = () => readdirSync(versions).sort().map((name) =>
    JSON.parse(readFileSync(join(versions, name), 'utf8'))
  )

  const renamed = { ...example, title: 'My canvas' }
  saveGraph(profile, renamed)
  assert.deepEqual(readdirSync(profile), ['graph.json'])
  assert.deepEqual(loadGraph(profile), renamed)

  saveGraph(profile, structuredClone(renamed))
  assert.deepEqual(readdirSync(profile), ['graph.json'])

  const moved = structuredClone(renamed)
  moved.nodes[0].x += 1
  saveGraph(profile, moved)
  const cleared = { title: '', nodes: [], edges: [] }
  saveGraph(profile, cleared)
  assert.deepEqual(snapshots(), [renamed, moved])
  assert.deepEqual(loadGraph(profile), cleared)
})

test('a failed snapshot leaves the saved canvas intact', (t) => {
  const profile = mkdtempSync('.graphit-test-')
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const saved = { ...example, title: 'Previously saved' }
  writeFileSync(join(profile, 'graph.json'), JSON.stringify(saved))
  writeFileSync(join(profile, 'versions'), 'blocked')

  assert.throws(() => saveGraph(profile, { ...saved, title: 'Unsaved edit' }))
  assert.deepEqual(loadGraph(profile), saved)
})

test('importing a saved graph restores the original model without changing providers', t => {
  const profile = mkdtempSync('.graphit-test-')
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const expected = structuredClone(example)
  const [inherited, chosen, , codex] = expected.nodes
  inherited.modelSettings = inherited.inheritedModelSettings = {
    model: 'configured', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'daybreakBlue',
  }
  chosen.modelSettings = { provider: 'private', model: 'selected' }
  codex.modelSettings = { effort: 'low' }
  const graph = structuredClone(expected)
  graph.nodes[0].modelSettings = { model: 'routed' }
  graph.nodes[1].inheritedModelSettings = { provider: 'other', model: 'different' }
  graph.nodes[2].modelSettings = { model: 'routed' }
  graph.nodes[2].inheritedModelSettings = null
  graph.nodes[3].inheritedModelSettings = chosen.modelSettings
  writeFileSync(join(profile, 'graph.json'), JSON.stringify(graph))
  assert.deepEqual(loadGraph(profile), expected)
})

test('canvas model and agent origin persist independently of node overrides', t => {
  const profile = mkdtempSync('.graphit-test-')
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const graph = structuredClone(example)
  graph.modelSettings = { provider: 'private', model: 'canvas' }
  graph.nodes[0].agentCreated = true
  graph.nodes[1].modelSettings = { model: 'override' }
  saveGraph(profile, graph)
  assert.deepEqual(loadGraph(profile), graph)

  for (const modelSettings of [null, [], { model: ' ' }, { model: 'canvas', apiKey: 'secret' }]) {
    assert.throws(() => saveGraph(profile, { ...graph, modelSettings }), /Invalid Graphit graph/)
  }
  for (const agentCreated of [null, false, 'true', {}]) {
    const nodes = [{ ...graph.nodes[0], agentCreated }, ...graph.nodes.slice(1)]
    assert.throws(() => saveGraph(profile, { ...graph, nodes }), /Invalid Graphit graph/)
  }
  assert.deepEqual(loadGraph(profile), graph)
})

test('project model preferences accept known scopes and reject incomplete providers and credentials', () => {
  assert.ok(validModelPreferences(undefined))
  assert.ok(validModelPreferences({}))
  assert.ok(validModelPreferences({
    lastCanvas: { model: 'canvas', effort: 'high' }, agentNode: {}, quickChat: { provider: 'private', model: 'chat' },
  }))
  for (const invalid of [
    null, [], new Date(), { unknown: {} }, { lastCanvas: null }, { agentNode: { model: ' ' } },
    { quickChat: { provider: 'private' } }, { lastCanvas: { model: 'canvas', apiKey: 'secret' } },
    { agentNode: { headers: [] } },
  ]) assert.equal(validModelPreferences(invalid), false)
})

test('model settings persist per node and invalid overrides leave the saved graph intact', t => {
  const profile = mkdtempSync('.graphit-test-')
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const graph = structuredClone(example)
  graph.nodes[0].modelSettings = {
    model: 'test-model', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'daybreakBlue',
  }
  graph.nodes[1].modelSettings = { effort: 'low' }
  saveGraph(profile, graph)

  for (const modelSettings of [
    null, [], { model: ' ' }, { effort: false }, { serviceTier: {} },
    { cyberAccessProgram: 'unknown' }, { approvalPolicy: 'never' },
  ]) {
    const nodes = [{ ...graph.nodes[0], modelSettings }, ...graph.nodes.slice(1)]
    assert.throws(() => saveGraph(profile, { ...graph, nodes }), /Invalid Graphit graph/)
  }
  assert.deepEqual(loadGraph(profile), graph)
})
