// node_modules/.bin/esbuild tests/model-preferences.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  chatModelSettings, chooseCanvasModel, chooseModel, forgetProvider, inheritedSelection, lastModelSettings,
  newCanvasSelection, rememberChatSettings, rememberModelOptions, resolveModelSettings, selectModel, supportedModelSettings,
} from '../src/model-preferences'
import type { Graph, ModelCatalog, ModelSettings, Step } from '../src/shared'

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
const catalog: ModelCatalog = {
  defaults: { model: 'advanced', effort: 'high' },
  models: ['advanced', 'other'].map(model => ({
    model, displayName: model, efforts: ['medium', 'high', 'ultra'], defaultEffort: 'medium',
    serviceTiers: [{ id: 'priority', name: 'Fast' }], cyber: ['standard'],
  })),
}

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
  rememberChatSettings('a', 'live', settings)
  assert.equal(chatModelSettings('a', { id: 'live' }), undefined)
  rememberModelOptions('a', { ...settings, ...ultra })
  assert.deepEqual(selectModel('a', 'private', catalog, 'advanced'), { provider: 'private', model: 'advanced', effort: 'high' })
})

test('legacy project selections stay separate from chat edits and remembered model options', () => {
  localStorage.setItem('graphit.taskPreferences.a', JSON.stringify([{ text: 'review', settings: standard }]))
  assert.equal(lastModelSettings('a'), undefined)
  localStorage.setItem('graphit.modelSettings.a', JSON.stringify(ultra))
  assert.equal(chatModelSettings('a'), undefined)
  assert.deepEqual(chatModelSettings('a', { id: 'live', settings: custom }), custom)
  rememberChatSettings('a', 'live', standard)
  rememberModelOptions('a', { model: 'advanced', effort: 'medium' })
  const node = { ...task, ...inheritedSelection(lastModelSettings('a')) }
  assert.deepEqual(node.modelSettings, ultra)
  assert.equal(lastModelSettings('b'), undefined)
  assert.deepEqual(chooseModel(node, custom), { ...task, modelSettings: custom })
  assert.deepEqual(chatModelSettings('a', { id: 'live', settings: custom }), standard)
})

test('explicit Codex defaults survive saving a node until Reset', () => {
  const node = chooseModel({ ...task, ...inheritedSelection(ultra) }, {})
  const saved = JSON.parse(JSON.stringify(node))
  assert.deepEqual(saved, { ...task, modelSettings: {} })
  assert.deepEqual(chooseModel(saved), task)
  localStorage.setItem('graphit.modelSettings.a', JSON.stringify({}))
  assert.equal(lastModelSettings('a'), undefined)
})

test('only the same live chat recovers its completed selections, Default and Reset', () => {
  const restored = { id: 'live', settings: standard }
  rememberChatSettings('a', restored.id, custom)
  rememberChatSettings('a', restored.id, { provider: 'different' })
  assert.deepEqual(chatModelSettings('a', restored), custom)
  assert.deepEqual(chatModelSettings('b', restored), standard)
  assert.deepEqual(chatModelSettings('a', { ...restored, id: 'later' }), standard)
  assert.equal(chatModelSettings('a'), undefined)
  assert.equal(lastModelSettings('a'), undefined)
  rememberChatSettings('a', restored.id, {})
  assert.deepEqual(chatModelSettings('a', restored), {})
  rememberChatSettings('a', restored.id, undefined)
  assert.equal(chatModelSettings('a', restored), undefined)
})

test('an incomplete provider cannot change a live chat or overwrite options for a catalog default', () => {
  const restored = { id: 'live', settings: standard }
  const partial = { provider: 'private', effort: 'medium' }
  for (const key of ['graphit.modelSettings.a', 'graphit.chatSettings.a']) {
    localStorage.setItem(key, JSON.stringify({ chatId: restored.id, settings: partial }))
    assert.deepEqual(chatModelSettings('a', restored), standard)
  }
  rememberModelOptions('a', { provider: 'private', ...ultra }, catalog)
  rememberModelOptions('a', partial, catalog)
  assert.deepEqual(selectModel('a', 'private', catalog, 'advanced'), { provider: 'private', ...ultra })
})

test('removing a provider clears its defaults across projects and preserves other selections', () => {
  localStorage.setItem('graphit.modelSettings.a', JSON.stringify(custom))
  localStorage.setItem('graphit.modelSettings.b', JSON.stringify(standard))
  localStorage.setItem('graphit.modelSettings.c', JSON.stringify({ ...custom, model: 'another' }))
  forgetProvider('private')
  assert.equal(lastModelSettings('a'), undefined)
  assert.deepEqual(lastModelSettings('b'), standard)
  assert.equal(lastModelSettings('c'), undefined)
})

test('a reconnect after choosing then deleting another provider cannot revive the previous route', () => {
  const restored = { id: 'live', settings: custom }
  const provider = 'graphit_615d21cb-918d-4938-aee1-4a5fa7374a22'
  assert.deepEqual(chatModelSettings('a', restored), custom)
  localStorage.setItem('graphit.modelSettings.a', JSON.stringify({ chatId: restored.id, removed: provider }))
  assert.deepEqual(chatModelSettings('a', restored), { provider })
  localStorage.removeItem('graphit.modelSettings.a')
  rememberChatSettings('b', restored.id, standard)
  rememberChatSettings('a', restored.id, { provider })
  assert.deepEqual(chatModelSettings('a', restored), custom)
  rememberChatSettings('a', restored.id, { provider, model: 'new' })
  assert.deepEqual(chatModelSettings('a', restored), { provider, model: 'new' })
  forgetProvider(provider)
  assert.deepEqual(chatModelSettings('a', restored), { provider })
  assert.deepEqual(chatModelSettings('b', restored), standard)
  assert.equal(lastModelSettings('a'), undefined)
  assert.equal(chatModelSettings('a', { id: 'later' }), undefined)
  rememberChatSettings('a', restored.id, {})
  assert.deepEqual(chatModelSettings('a', restored), {})
  rememberChatSettings('a', restored.id, undefined)
  assert.equal(chatModelSettings('a', restored), undefined)
})

test('selecting a model recalls only its options in the same project and provider', () => {
  rememberModelOptions('a', ultra, catalog)
  const recalled = selectModel('a', undefined, catalog, 'advanced')
  assert.deepEqual({ ...recalled }, ultra)
  recalled.effort = 'medium'
  assert.deepEqual(selectModel('a', undefined, catalog, 'advanced'), ultra)
  assert.deepEqual(selectModel('a', undefined, catalog, 'other'), { model: 'other', effort: 'medium' })
  assert.deepEqual(selectModel('b', undefined, catalog, 'advanced'), { model: 'advanced', effort: 'high' })
  assert.deepEqual(selectModel('a', 'private', catalog, 'advanced'), { provider: 'private', model: 'advanced', effort: 'high' })
  assert.equal(lastModelSettings('a'), undefined)
  assert.equal(chatModelSettings('a', { id: 'live' }), undefined)
})

test('explicit options on the configured model survive Default and Reset, and individual options can be cleared', () => {
  const { model, ...options } = ultra
  rememberModelOptions('a', options, catalog)
  rememberModelOptions('a', {}, catalog)
  rememberModelOptions('a', undefined, catalog)
  assert.deepEqual(selectModel('a', undefined, catalog, model), ultra)
  const changed = { model, effort: 'ultra', serviceTier: 'default' }
  rememberModelOptions('a', changed, catalog)
  assert.deepEqual(selectModel('a', undefined, catalog, model), changed)
  rememberModelOptions('a', { model }, catalog)
  assert.deepEqual(selectModel('a', undefined, catalog, model), { model, effort: 'high' })
  assert.deepEqual(supportedModelSettings({}, catalog), {})
  assert.deepEqual(supportedModelSettings({ serviceTier: 'default' }, catalog), { serviceTier: 'default' })
})

test('changed or missing capabilities filter both edited and recalled options', () => {
  rememberModelOptions('a', ultra)
  const limited = { ...catalog, models: [{ ...catalog.models[0], efforts: ['medium'], serviceTiers: [], cyber: [] }] }
  const expected = { model: 'advanced', effort: 'medium' }
  assert.deepEqual(selectModel('a', undefined, limited, 'advanced'), expected)
  assert.deepEqual(supportedModelSettings(ultra, limited), expected)
  assert.deepEqual(selectModel('a', undefined, catalog, 'advanced'), ultra)
  const sparse = { defaults: {}, models: [{ model: 'advanced', displayName: 'Advanced' }] } as ModelCatalog
  rememberModelOptions('a', { ...ultra, provider: 'private' })
  assert.deepEqual(selectModel('a', 'private', sparse, 'advanced'), { provider: 'private', model: 'advanced' })
})

test('provider deletion clears only its remembered options across projects', () => {
  for (const project of ['a', 'b']) {
    rememberModelOptions(project, { provider: 'private', ...ultra }, catalog)
    rememberModelOptions(project, { provider: 'private.other', ...ultra }, catalog)
    rememberModelOptions(project, ultra, catalog)
  }
  forgetProvider('private')
  for (const project of ['a', 'b']) {
    assert.deepEqual(selectModel(project, 'private', catalog, 'advanced'), { provider: 'private', model: 'advanced', effort: 'high' })
    assert.deepEqual(selectModel(project, 'private.other', catalog, 'advanced'), { provider: 'private.other', ...ultra })
    assert.deepEqual(selectModel(project, undefined, catalog, 'advanced'), ultra)
  }
})

test('unavailable storage leaves the live chat and catalog choices usable', () => {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('Blocked') } })
  rememberChatSettings('a', 'live', ultra)
  rememberModelOptions('a', ultra, catalog)
  forgetProvider('private')
  assert.deepEqual(chatModelSettings('a', { id: 'live', settings: custom }), custom)
  assert.deepEqual(selectModel('a', undefined, catalog, 'advanced'), { model: 'advanced', effort: 'high' })
})
