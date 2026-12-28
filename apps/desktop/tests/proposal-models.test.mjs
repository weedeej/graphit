// Run node tests/proposal-models.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

const src = fileURLToPath(new URL('../src/', import.meta.url))
const { outputFiles } = await build({
  entryPoints: [join(src, 'renderer.tsx')], bundle: true, write: false, outdir: '.', loader: { '.woff2': 'dataurl' },
})
const host = await build({
  stdin: { resolveDir: src, contents: `
    export { LibraryStore } from './library'
    export { resolveModelSettings } from './model-preferences'
  ` },
  bundle: true, write: false, platform: 'node',
})
const module = {}
compileFunction(host.outputFiles[0].text, ['require', 'module'])(createRequire(import.meta.url), module)
const { LibraryStore, resolveModelSettings } = module.exports

test('accepted proposal and fresh Quick Chat use independent saved defaults through override, Reset and reopen', async t => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-proposal-models-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const canvas = { model: 'canvas', effort: 'medium' }
  const agent = { model: 'agent', effort: 'high' }
  const manual = { model: 'manual', effort: 'medium' }
  const chat = { model: 'chat', effort: 'medium' }
  const open = () => new LibraryStore(profile, async () => true)
  let store = open()
  const { projectId, graph } = store.newCanvas(store.openProject(profile).project.id)
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
  await installCanvas(page, graph)
  await page.exposeFunction('loadLibrary', () => store.data)
  await page.exposeFunction('saveCanvas', (graph, id, groups) => store.edit(id, graph, groups))
  await page.exposeFunction('saveTabs', (tabs, active) => store.setTabs(tabs, active))
  await page.exposeFunction('reviewCanvas', (...args) => store.reviewCanvas(...args))
  await page.exposeFunction('setModelPreference', (...args) => store.setModelPreference(...args))
  await page.exposeFunction('startRun', (graph, id, mode) => {
    store.edit(id, graph)
    store.dispatch(id, mode)
    store.stop(id) // Check the approved inputs without contacting a provider.
    return store.canvas(id).run
  })
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  async function reopen() {
    store = open()
    await page.goto('https://graphit.test/')
    await page.evaluate(() => {
      Object.assign(window.graphit, {
        connect: window.loadLibrary, load: window.loadLibrary, save: window.saveCanvas, setTabs: window.saveTabs,
        reviewCanvas: window.reviewCanvas, run: window.startRun, setModelPreference: window.setModelPreference,
        listProviders: async () => [], codexStatus: async () => ({ installed: true, signedIn: true }),
        listModels: async () => ({
          defaults: {},
          models: ['canvas', 'agent', 'manual', 'chat'].map(model => ({
            model, displayName: model, efforts: ['medium', 'high'], defaultEffort: 'medium',
          })),
        }),
        onChatProgress: () => () => {}, closeChat: async () => {},
        sendChat: async (id, projectId, message, settings) => {
          window.sent = { projectId, settings }
          return 'Received ' + message
        },
      })
    })
    await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
    await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
    await page.getByTestId('rf__minimap').waitFor()
  }
  const button = name => page.getByRole('button', { name, exact: true })
  const field = (scope, name) => scope.getByRole('combobox', { name, exact: true })
  const agentGroup = page.getByRole('group', { name: 'Agent-Created Nodes' })
  const chatGroup = page.getByRole('group', { name: 'Quick Chat' })
  async function defaults() {
    await button('Settings').click()
    await button('Default Models').click()
  }
  async function inspect(title, expected) {
    await button(title).click()
    await button('Model settings').click()
    assert.equal(await field(page, 'Model').inputValue(), expected.model)
    assert.equal(await field(page, 'Reasoning').inputValue(), expected.effort)
  }
  async function run(expected) {
    const previous = store.canvas(id).run?.dispatchId
    await button('Run').click()
    await t.waitFor(() => assert.notEqual(store.canvas(id).run.dispatchId, previous))
    const { graph, agentNodeSettings } = store.canvas(id).run
    const preferences = { agentNode: agentNodeSettings ?? undefined }
    assert.deepEqual(graph.nodes.map(node => resolveModelSettings({ kind: 'node', graph, node, preferences })), expected)
  }
  async function sendInNewChat() {
    await inspect('Quick Chat for ' + basename(profile), chat)
    await page.keyboard.press('Escape')
    const input = page.getByRole('textbox', { name: 'Message' })
    await input.fill('Summarize')
    await input.press('Enter')
    await page.getByRole('log').getByText('Received Summarize').waitFor()
    assert.deepEqual(await page.evaluate(() => window.sent), { projectId, settings: chat })
    await button('Close chat').click()
  }

  await reopen()
  await button('Canvas model settings').click()
  await field(page, 'Model').selectOption(canvas.model)
  await page.keyboard.press('Escape')
  await defaults()
  await field(chatGroup, 'Model').selectOption(chat.model)
  await field(agentGroup, 'Provider').selectOption({ label: 'Default (Codex config)' })
  await field(agentGroup, 'Model').selectOption(agent.model)
  await field(agentGroup, 'Reasoning').selectOption(agent.effort)
  await button('Close settings').click()

  const { id } = await store.proposeCanvasWithSelection(projectId, {
    title: 'Release notes',
    nodes: [
      { id: 'draft', title: 'Draft', instruction: 'Draft notes.' },
      { id: 'proof', title: 'Proofread', instruction: 'Check spelling.' },
    ],
    edges: [{ source: 'draft', target: 'proof' }],
  })
  await reopen()
  const tab = page.getByRole('tab', { name: 'Release notes', exact: true })
  await tab.getByText('Pending').waitFor()
  await tab.click()
  await button('Accept canvas').click()
  await button('Run').waitFor()
  await inspect('Proofread', agent)
  await field(page, 'Model').selectOption(manual.model)
  await button('Close').click()
  await run([agent, manual])

  await reopen()
  await sendInNewChat()
  await inspect('Draft', agent)
  await button('Close').click()
  await inspect('Proofread', manual)
  await button('Reset').click()
  assert.equal(await field(page, 'Model').inputValue(), agent.model)
  await button('Close').click()
  await run([agent, agent])
  await defaults()
  await agentGroup.getByRole('button', { name: 'Reset' }).click()
  await button('Close settings').click()
  await reopen()
  await inspect('Proofread', canvas)
  await button('Close').click()
  await run([canvas, canvas])
  await sendInNewChat()
})
