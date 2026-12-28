// Run from the project root: node_modules/.bin/esbuild tests/usage-pricing.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import type { UsageAttempt } from '../src/shared'
import { estimateUsd } from '../src/usage-pricing'

const attempt: UsageAttempt = {
  nodeId: 'task', attemptId: 'first', status: 'completed', provider: 'openai', model: 'gpt-5.3-codex',
  inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 100_000,
}

test('prices cached input once and includes output for the recorded model', () => {
  assert.equal(estimateUsd(attempt), 2.52)
  assert.equal(estimateUsd({ ...attempt, model: 'gpt-5.4-mini' }), 0.93)
  assert.equal(estimateUsd({ ...attempt, model: 'gpt-5.4-nano' }), 0.253)
  assert.equal(estimateUsd({ ...attempt, model: 'gpt-4.1' }), 2.2)
  assert.equal(estimateUsd({ ...attempt, model: 'gpt-4.1-mini' }), 0.44)
  assert.equal(estimateUsd({ ...attempt, model: 'gpt-4o' }), 3)
  assert.equal(estimateUsd({ ...attempt, model: 'gpt-4o-mini' }), 0.18)
  assert.equal(estimateUsd({ ...attempt, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }), 0)
})

test('prices each model only for its portion of a rerouted attempt', () => {
  const first = { model: 'gpt-5.3-codex', inputTokens: 100, cachedInputTokens: 25, outputTokens: 5 }
  const last = { model: 'gpt-5.4-mini', inputTokens: 40, cachedInputTokens: 10, outputTokens: 4 }
  const rerouted = { ...attempt, model: last.model, inputTokens: 140, cachedInputTokens: 35, outputTokens: 9,
    modelUsage: [first, last] }
  assert.equal(estimateUsd(rerouted), 0.000246875)
  assert.equal(estimateUsd({ ...rerouted, provider: 'custom' }), undefined)
  assert.equal(estimateUsd({ ...rerouted, inputTokens: 141 }), undefined)
  assert.equal(estimateUsd({ ...rerouted, modelUsage: [] }), undefined)
  for (const missing of [{ model: 'other' }, { inputTokens: undefined }, { cachedInputTokens: undefined },
    { outputTokens: undefined }]) {
    assert.equal(estimateUsd({ ...rerouted, modelUsage: [{ ...first, ...missing }, last] }), undefined)
  }
})

test('uses standard rates only when every request is known to be within the short context tier', () => {
  const usage = { ...attempt, model: 'gpt-6.3-astra', inputTokens: 272_000, cachedInputTokens: 272_000, outputTokens: 1_000 }
  assert.equal(estimateUsd(usage), 0.1488)
  assert.equal(estimateUsd({ ...usage, inputTokens: 272_001 }), undefined)
  assert.equal(estimateUsd({ ...attempt, model: 'gpt-5.4' }), undefined)
})

test('does not substitute OpenAI prices for other providers or unverified model IDs', () => {
  for (const provider of [undefined, 'OpenAI', 'custom', 'graphit_12345678-1234-1234-1234-123456789abc']) {
    assert.equal(estimateUsd({ ...attempt, provider }), undefined)
  }
  for (const model of [undefined, 'gpt-5.3-codex-spark', 'constructor']) {
    assert.equal(estimateUsd({ ...attempt, model }), undefined)
  }
})

test('missing, inconsistent or invalid counts leave cost unknown', () => {
  for (const field of ['inputTokens', 'cachedInputTokens', 'outputTokens']) {
    for (const value of [undefined, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(estimateUsd({ ...attempt, [field]: value }), undefined)
    }
  }
  assert.equal(estimateUsd({ ...attempt, cachedInputTokens: 1_000_001 }), undefined)
})
