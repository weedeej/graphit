// node_modules/.bin/esbuild tests/model-preferences.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  forgetProvider, lastModelSettings, matchTaskSettings, rememberModelSettings, saveTaskPreferences, taskPreferences,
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
