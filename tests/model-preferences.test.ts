// node_modules/.bin/esbuild tests/model-preferences.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  chooseModel, forgetProvider, inheritedSelection, lastModelSettings, rememberModelSettings,
} from '../src/model-preferences'

class MemoryStorage {
  [key: string]: unknown
  getItem(key: string) { return this[key] ?? null }
  setItem(key: string, value: string) { this[key] = value }
  removeItem(key: string) { delete this[key] }
}

test.beforeEach(() => {
  Object.defineProperty(globalThis, 'localStorage', { value: new MemoryStorage(), configurable: true })
})

const custom = { provider: 'private', model: 'unlisted', effort: 'high' }
const standard = { model: 'other' }
const task = { id: 'notes', title: 'Review', instruction: 'Check the guide.', x: 0, y: 0 }
const ultra = { model: 'advanced', effort: 'ultra', serviceTier: 'priority', cyberAccessProgram: 'standard' } as const

test('only project settings supply the initial model, reasoning, speed and cyber access', () => {
  localStorage.setItem('graphit.taskPreferences.a', JSON.stringify([{ text: 'review', settings: standard }]))
  assert.equal(lastModelSettings('a'), undefined)
  rememberModelSettings('a', ultra)
  const node = { ...task, ...inheritedSelection(lastModelSettings('a')) }
  assert.deepEqual(node.modelSettings, ultra)
  assert.equal(lastModelSettings('b'), undefined)
  assert.deepEqual(chooseModel(node, custom), { ...task, modelSettings: custom })
})

test('explicit Codex defaults survive saving a node until Reset', () => {
  const node = chooseModel({ ...task, ...inheritedSelection(ultra) }, {})
  const saved = JSON.parse(JSON.stringify(node))
  assert.deepEqual(saved, { ...task, modelSettings: {} })
  assert.deepEqual(chooseModel(saved), task)
  rememberModelSettings('a', ultra)
  rememberModelSettings('a', {})
  assert.equal(lastModelSettings('a'), undefined)
})

test('an incomplete provider choice cannot override the last configured selection', () => {
  rememberModelSettings('a', custom)
  rememberModelSettings('a', { provider: 'different' })
  assert.deepEqual(lastModelSettings('a'), custom)
})

test('removing a provider clears its defaults across projects and preserves other selections', () => {
  rememberModelSettings('a', custom)
  rememberModelSettings('b', standard)
  rememberModelSettings('c', { ...custom, model: 'another' })
  forgetProvider('private')
  assert.equal(lastModelSettings('a'), undefined)
  assert.deepEqual(lastModelSettings('b'), standard)
  assert.equal(lastModelSettings('c'), undefined)
})
