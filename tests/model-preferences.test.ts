// node_modules/.bin/esbuild tests/model-preferences.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  chooseCanvasModel, chooseModel, followModelSettings, forgetProvider, inheritedSelection, lastModelSettings,
  newCanvasSelection, rememberModelSettings, resolveModelSettings,
} from '../src/model-preferences'
import type { Graph, ModelSettings, Step } from '../src/shared'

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
const canvas: Graph = { title: 'Review', nodes: [task], edges: [] }

test('only new canvases take a snapshot of the last canvas selection', () => {
  const lastCanvas: ModelSettings = { ...ultra }
  const preferences = { lastCanvas, agentNode: custom, quickChat: standard }
  const graph = { ...canvas, ...newCanvasSelection(preferences) }
  lastCanvas.model = 'later'
  const saved = JSON.parse(JSON.stringify(graph))
  assert.deepEqual(resolveModelSettings({ kind: 'canvas', graph: saved }), ultra)
  assert.deepEqual(resolveModelSettings({ kind: 'node', graph: saved, node: task, preferences }), ultra)
  assert.equal(resolveModelSettings({ kind: 'node', graph: canvas, node: task, preferences }), undefined)
  assert.deepEqual(newCanvasSelection(preferences), { modelSettings: { ...ultra, model: 'later' } })
  assert.deepEqual(newCanvasSelection({ lastCanvas: {} }), { modelSettings: {} })
  assert.deepEqual(newCanvasSelection({ agentNode: custom, quickChat: standard }), {})
})

test('canvas choice and Reset retire legacy copies and leave pinned choices intact', () => {
  const graph: Graph = { ...canvas, nodes: [
    { ...task, ...inheritedSelection(custom) },
    { ...task, id: 'pinned', modelSettings: custom },
    { ...task, id: 'default', modelSettings: {} },
  ] }
  const choices = (graph: Graph) => graph.nodes.map(node => resolveModelSettings({ kind: 'node', graph, node }))
  const updated = chooseCanvasModel(graph, ultra)
  assert.deepEqual(choices(graph), [custom, custom, {}])
  assert.deepEqual(choices(updated), [ultra, custom, {}])
  assert.deepEqual(choices(chooseCanvasModel(graph, {})), [{}, custom, {}])
  assert.deepEqual(choices(chooseCanvasModel(graph)), [undefined, custom, {}])
  const reset = chooseCanvasModel(updated)
  assert.deepEqual(choices(reset), [undefined, custom, {}])
  assert.equal(resolveModelSettings({ kind: 'canvas', graph: reset }), undefined)
})

test('agent defaults apply only to agent-created nodes and explicit choices replace the whole selection', () => {
  const graph = chooseCanvasModel(canvas, ultra)
  const agent: Step = { ...task, agentCreated: true }
  const preferences = { agentNode: custom, quickChat: standard }
  const resolve = (node: Step) => resolveModelSettings({ kind: 'node', graph, node, preferences })
  assert.deepEqual(resolve(task), ultra)
  assert.deepEqual(resolve(agent), custom)
  assert.deepEqual(resolveModelSettings({ kind: 'node', graph, node: agent }), ultra)
  assert.deepEqual(resolveModelSettings({ kind: 'node', graph, node: agent, preferences: { agentNode: {} } }), {})
  assert.deepEqual(resolve(chooseModel(agent, { effort: 'low' })), { effort: 'low' })
  assert.deepEqual(resolve(chooseModel(agent, {})), {})
  assert.deepEqual(resolve(chooseModel(chooseModel(agent, {}))), custom)
  assert.deepEqual(resolve(chooseModel(chooseModel(graph.nodes[0], standard))), ultra)
})

test('Quick Chat has an independent default and subagents take the complete effective parent selection', () => {
  const preferences = { lastCanvas: ultra, agentNode: standard, quickChat: custom }
  assert.equal(resolveModelSettings({ kind: 'quickChat', preferences: { lastCanvas: ultra, agentNode: standard } }), undefined)
  assert.deepEqual(resolveModelSettings({ kind: 'quickChat', preferences }), custom)
  assert.deepEqual(resolveModelSettings({ kind: 'quickChat', preferences, settings: {} }), {})
  const settings = { ...ultra, provider: 'private' }
  const parent = resolveModelSettings({ kind: 'quickChat', preferences, settings })
  assert.deepEqual(resolveModelSettings({ kind: 'subagent', parent }), settings)
  assert.deepEqual(resolveModelSettings({ kind: 'subagent', parent: {} }), {})
  assert.equal(resolveModelSettings({ kind: 'subagent', parent: undefined }), undefined)
})

test('invalid settings and provider credentials cannot become model choices', () => {
  const settings = { ...custom, apiKey: 'private-key' }
  assert.throws(() => chooseCanvasModel(canvas, settings), /Invalid model/)
  assert.throws(() => chooseModel(canvas.nodes[0], settings), /Invalid model/)
  assert.throws(() => newCanvasSelection({ lastCanvas: settings }), /Invalid model/)
  assert.throws(() => resolveModelSettings({ kind: 'quickChat', settings }), /Invalid model/)
  assert.throws(() => resolveModelSettings({ kind: 'subagent', parent: { model: ' ' } }), /Invalid model/)
  rememberModelSettings('a', settings)
  assert.equal(localStorage.getItem('graphit.modelSettings.a'), null)
})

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

test('a reconnect after choosing then deleting another provider cannot revive the previous route', t => {
  const restored = { id: 'live', settings: custom }
  const provider = 'graphit_615d21cb-918d-4938-aee1-4a5fa7374a22'
  let choice = lastModelSettings('a', restored)
  assert.deepEqual(choice, custom)
  t.after(followModelSettings('a', { id: restored.id, update: value => { choice = value } }))
  rememberModelSettings('b', standard)
  rememberModelSettings('a', { provider })
  assert.deepEqual(choice, custom)
  rememberModelSettings('a', { provider, model: 'new' })
  forgetProvider(provider)
  assert.equal(choice?.provider, provider)
  assert.equal(lastModelSettings('a', restored)?.provider, provider)
  assert.equal(lastModelSettings('a'), undefined)
  assert.equal(lastModelSettings('a', { id: 'later' }), undefined)
  rememberModelSettings('a', {})
  assert.deepEqual(lastModelSettings('a', restored), {})
  rememberModelSettings('a', undefined)
  assert.equal(lastModelSettings('a', restored), undefined)
})
