// node_modules/.bin/esbuild tests/model-preferences.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  forgetProvider, lastModelSettings, matchTaskSettings, rememberModelSettings, saveTaskPreferences, settingsForStep, taskPreferences,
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

test('matches the first literal phrase for this project and provider, retaining an unavailable model', () => {
  saveTaskPreferences('a', [
    { text: 'C++', settings: custom },
    { text: 'c++', settings: standard },
    { text: 'review', settings: { model: 'later' } },
  ])
  const task = 'Review my C++ code'
  assert.deepEqual(matchTaskSettings('a', task), standard)
  assert.deepEqual(matchTaskSettings('a', task, { provider: 'private', model: 'current' }), custom)
  assert.equal(matchTaskSettings('a', task, { provider: 'different' }), undefined)
  assert.equal(matchTaskSettings('b', task, custom), undefined)
  assert.equal(matchTaskSettings('a', 'C code'), undefined)
})

test('handoff steps match preferences and inherit defaults only within the source provider', () => {
  const source = { provider: 'private', model: 'source' }
  const defaults = { provider: 'private', model: 'default' }
  const node = {
    id: 'docs', title: 'Docs', instruction: 'Review the guide. Check links.', x: 0, y: 0,
    modelSettings: source, inheritedModelSettings: defaults,
  }
  const rules = [{ text: 'guide', settings: standard }, { text: 'guide', settings: custom }]
  assert.deepEqual(settingsForStep(node, 'Review the guide.', rules), custom)
  assert.deepEqual(settingsForStep(node, 'Check links.', rules), defaults)
  const inconsistent = { ...node, inheritedModelSettings: standard }
  assert.deepEqual(settingsForStep(inconsistent, 'Review the guide.', rules), source)
  assert.deepEqual(settingsForStep(inconsistent, 'Check links.', rules), source)
  assert.equal(settingsForStep({ ...node, modelSettings: undefined }, 'Review the guide.', rules), undefined)
})

test('blank phrases and incomplete selections cannot trigger a change', () => {
  saveTaskPreferences('a', [
    { text: ' ', settings: standard },
    { text: 'review', settings: { effort: 'high' } },
    { text: 'code', settings: { model: ' ' } },
  ])
  assert.equal(matchTaskSettings('a', 'review code'), undefined)
})

test('removing a provider clears its defaults and rules across projects and preserves other selections', () => {
  rememberModelSettings('a', custom)
  rememberModelSettings('b', standard)
  const retained = { text: 'review', settings: standard }
  const removed = { text: 'review', settings: custom }
  saveTaskPreferences('a', [removed, retained])
  saveTaskPreferences('b', [removed])
  forgetProvider('private')
  assert.deepEqual(taskPreferences('a'), [retained])
  assert.deepEqual(taskPreferences('b'), [])
  assert.equal(lastModelSettings('a'), undefined)
  assert.deepEqual(lastModelSettings('b'), standard)
  saveTaskPreferences('a', [])
  assert.equal(matchTaskSettings('a', 'review'), undefined)
})
