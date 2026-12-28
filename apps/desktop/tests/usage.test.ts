// node_modules/.bin/esbuild tests/usage.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { LibraryStore } from '../src/library'
import type { CanvasDoc, UsageAttempt } from '../src/shared'
import { nodeUsage, summarizeUsage, uniqueAttempts } from '../src/usage'
import { estimateUsd } from '../src/usage-pricing'
import { example, seedExample } from './example.mjs'

function attempt(nodeId: string, inputTokens: number, attemptId = nodeId): UsageAttempt {
  return {
    nodeId, attemptId, status: 'completed', provider: 'openai', model: 'gpt-5.3-codex',
    inputTokens, cachedInputTokens: 0, outputTokens: 0,
  }
}

test('snapshots update one attempt in place and cached input is already part of input', () => {
  const first = { ...attempt('chat', 10, 'first'), status: 'running' as const, stepIndex: 0 }
  const second = { ...attempt('chat', 20, 'second'), stepIndex: 0 }
  const records: UsageAttempt[] = [
    first, second, { ...first, inputTokens: 50, cachedInputTokens: 30, outputTokens: 5 },
    { nodeId: 'chat', attemptId: 'first', status: 'stopped' },
  ]
  assert.deepEqual(uniqueAttempts(records).map(a => [a.attemptId, a.status]), [['first', 'stopped'], ['second', 'completed']])
  const totals = summarizeUsage(records)
  assert.equal(totals.inputTokens, 70)
  assert.equal(totals.cachedInputTokens, 30)
  assert.equal(totals.outputTokens, 5)
  assert.equal(totals.totalTokens, 75)
})

test('missing and invalid measurements do not become zero or hide independent metrics', () => {
  const empty = summarizeUsage([])
  assert.equal(empty.inputTokens, undefined)
  assert.equal(empty.cachedInputTokens, undefined)
  assert.equal(empty.outputTokens, undefined)
  assert.equal(empty.totalTokens, undefined)
  assert.equal(empty.estimatedUsd, undefined)
  const zero = attempt('zero', 0)
  assert.equal(summarizeUsage([zero]).totalTokens, 0)
  assert.equal(summarizeUsage([zero]).estimatedUsd, 0)
  const other = attempt('other', 10)
  const unknown = summarizeUsage([zero, { ...other, provider: 'custom' }])
  assert.equal(unknown.estimatedUsd, undefined)
  assert.equal(unknown.totalTokens, 10)
  for (const outputTokens of [undefined, -1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const partial = summarizeUsage([zero, { ...other, outputTokens }])
    assert.equal(partial.inputTokens, 10)
    assert.equal(partial.outputTokens, undefined)
    assert.equal(partial.totalTokens, undefined)
    assert.equal(partial.estimatedUsd, undefined)
  }
  for (const inputTokens of [undefined, -1]) {
    const partial = summarizeUsage([zero, { ...other, inputTokens, cachedInputTokens: 3 }])
    assert.equal(partial.inputTokens, undefined)
    assert.equal(partial.cachedInputTokens, 3)
    assert.equal(partial.totalTokens, undefined)
    assert.equal(partial.estimatedUsd, undefined)
  }
  for (const cachedInputTokens of [undefined, 11]) {
    const partial = summarizeUsage([zero, { ...other, cachedInputTokens }])
    assert.equal(partial.cachedInputTokens, undefined)
    assert.equal(partial.totalTokens, 10)
    assert.equal(partial.estimatedUsd, undefined)
  }
  assert.equal(summarizeUsage([other, attempt('large', Number.MAX_SAFE_INTEGER)]).inputTokens, undefined)
})

test('branch totals follow Start and count each side of a split and join only once', () => {
  const graph = structuredClone(example)
  graph.startId = 'files'
  graph.nodes.push({ ...graph.nodes[0], id: 'outside' }, { ...graph.nodes[0], id: 'extra', additionOf: 'files' })
  graph.edges.push({ source: 'outside', target: 'files' }, { source: 'outside', target: 'overview' },
    { source: 'files', target: 'extra' })
  const doc: CanvasDoc = {
    id: 'canvas', projectId: 'project', graph, activity: [], progress: [],
    usageAttempts: [attempt('files', 1), attempt('docs', 2), attempt('structure', 4), attempt('overview', 8),
      attempt('extra', 16), attempt('outside', 32)],
  }
  const start = nodeUsage(doc, 'files')
  const side = nodeUsage(doc, 'docs')
  const end = nodeUsage(doc, 'overview')
  assert.equal(start.upstream, undefined)
  assert.equal(summarizeUsage(start.downstream!).totalTokens, 15)
  assert.equal(summarizeUsage(side.upstream!).totalTokens, 3)
  assert.equal(summarizeUsage(side.downstream!).totalTokens, 10)
  assert.equal(summarizeUsage(end.upstream!).totalTokens, 15)
  assert.equal(end.downstream, undefined)
  assert.equal(nodeUsage(doc, 'outside').downstream, undefined)
  assert.equal(summarizeUsage(nodeUsage(doc, 'outside').attempts).totalTokens, 32)
  assert.deepEqual(nodeUsage(doc, 'extra').attempts, [])
})

test('a legacy checkpoint without usage makes only its branches incomplete', () => {
  const doc: CanvasDoc = {
    id: 'canvas', projectId: 'project', graph: example, activity: [],
    progress: [{ nodeId: 'structure', status: 'completed' }],
    usageAttempts: [attempt('files', 10), attempt('docs', 20)],
  }
  assert.equal(summarizeUsage(nodeUsage(doc, 'files').downstream!).totalTokens, undefined)
  assert.equal(summarizeUsage(nodeUsage(doc, 'overview').upstream!).estimatedUsd, undefined)
  assert.equal(summarizeUsage(nodeUsage(doc, 'docs').upstream!).totalTokens, 30)
  assert.equal(summarizeUsage(nodeUsage(doc, 'files').attempts).totalTokens, 10)
})

test('a rerouted attempt survives interruption as one saved attempt with both models', t => {
  const profile = mkdtempSync(join(tmpdir(), 'graphit-usage-'))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  seedExample(profile, profile)
  const store = new LibraryStore(profile)
  const id = store.data.activeId
  const first = { ...attempt('files', 100), status: 'running' as const }
  const modelUsage = [
    { model: first.model, inputTokens: 100, cachedInputTokens: 0, outputTokens: 0 },
    { model: 'gpt-5.4-mini', inputTokens: 40, cachedInputTokens: 0, outputTokens: 0 },
  ]
  store.begin(id, 'run')
  store.usage(id, first)
  store.usage(id, { ...first, model: 'gpt-5.4-mini', inputTokens: 140, modelUsage })
  const doc = new LibraryStore(profile).canvas(id)
  const { attempts } = nodeUsage(doc, 'files')
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0].status, 'stopped')
  assert.deepEqual(attempts[0].modelUsage, modelUsage)
  const totals = summarizeUsage(attempts)
  assert.equal(totals.totalTokens, 140)
  assert.equal(totals.estimatedUsd, 0.000205)
})

test('retry, interruption and resume retain earlier costs without rebilling completed branches', t => {
  const profile = mkdtempSync(join(tmpdir(), 'graphit-usage-'))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  seedExample(profile, profile)
  const open = () => new LibraryStore(profile)
  let store = open()
  const id = store.data.activeId
  function save(record: UsageAttempt) {
    store.usage(id, record)
    const { nodeId, status } = record
    store.checkpoint(id, { nodeId, status, output: status === 'completed' ? 'Done' : undefined })
  }
  store.begin(id, 'run')
  save(attempt('files', 10))
  save(attempt('structure', 20))
  const failed = { ...attempt('docs', 30, 'original'), status: 'failed' as const }
  save(failed)
  store.begin(id, { retry: 'docs' })
  const retry = { ...attempt('docs', 40, 'retry'), status: 'running' as const, cachedInputTokens: 10 }
  save({ ...retry, inputTokens: 15 })
  store.usage(id, retry)
  const retried = nodeUsage(store.canvas(id), 'docs')
  assert.equal(summarizeUsage(retried.attempts).estimatedUsd, estimateUsd(failed)! + estimateUsd(retry)!)
  assert.equal(summarizeUsage(retried.upstream!).totalTokens, 80)

  store = open()
  store.begin(id, 'resume')
  const resumed = { ...attempt('docs', 50, 'resumed'), model: 'gpt-5.4-mini' }
  save(resumed)
  save(attempt('overview', 60))
  const doc = open().canvas(id)
  const { attempts } = nodeUsage(doc, 'docs')
  assert.deepEqual(attempts.map(a => a.status), ['failed', 'stopped', 'completed'])
  assert.equal(summarizeUsage(attempts).estimatedUsd, estimateUsd(failed)! + estimateUsd(retry)! + estimateUsd(resumed)!)
  assert.equal(summarizeUsage(attempts).totalTokens, 120)
  assert.equal(summarizeUsage(nodeUsage(doc, 'overview').upstream!).totalTokens, 210)
  assert.equal(summarizeUsage(nodeUsage(doc, 'files').downstream!).totalTokens, 210)
})
