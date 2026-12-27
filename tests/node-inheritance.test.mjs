// Run node tests/node-inheritance.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/renderer.tsx', import.meta.url))],
  bundle: true, write: false, outdir: '.', loader: { '.woff2': 'dataurl' },
})
const canvas = { model: 'advanced', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'standard' }
const start = { id: 'start', title: '', instruction: '', x: 0, y: 0 }
const initial = { title: 'Release', startId: start.id, nodes: [start], edges: [], modelSettings: canvas }

async function editor(t, graph = initial) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
  await installCanvas(page, graph)
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  async function open(saved) {
    await page.goto('https://graphit.test/')
    await page.evaluate(async saved => {
      const session = await window.graphit.load()
      if (saved) session.canvases[0].graph = saved
      session.projects[0].modelPreferences = { agentNode: { model: 'agent' } }
      session.projects.unshift({ id: 'other', folder: 'C:\\Other', modelPreferences: { agentNode: { model: 'other' } } })
      window.graphit.connect = async () => session
      window.graphit.listProviders = async () => []
      window.graphit.codexStatus = async () => ({ installed: true })
      window.graphit.setModelPreference = async (projectId, scope, value) => ({ [scope]: value })
      window.graphit.listModels = async () => ({
        defaults: { model: 'basic' },
        models: [
          { model: 'advanced', displayName: 'Advanced', efforts: ['medium', 'high'], defaultEffort: 'medium',
            serviceTiers: [{ id: 'priority', name: 'Fast' }], cyber: ['standard'] },
          { model: 'basic', displayName: 'Basic', efforts: [], serviceTiers: [], cyber: [] },
          { model: 'agent', displayName: 'Agent', efforts: [], serviceTiers: [], cyber: [] },
        ],
      })
    }, saved)
    await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
    await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
    await page.getByTestId('rf__minimap').waitFor()
  }
  await open()
  const button = name => page.getByRole('button', { name, exact: true })
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const picker = inspector.getByRole('dialog', { name: 'Model settings' })
  const field = name => picker.getByRole('combobox', { name, exact: true })
  const reset = picker.getByRole('button', { name: 'Reset' })
  const saved = () => page.evaluate(() => window.saved)
  async function inspect(name, model) {
    if (name) await button(name).click()
    await inspector.getByRole('button', { name: 'Model settings' }).click()
    assert.equal(await field('Model').inputValue(), model)
  }
  return { page, open, button, inspector, field, reset, saved, inspect }
}

test('Start, Add node and connected tasks follow the saved canvas independently of node overrides', async t => {
  const { page, open, button, inspector, field, reset, saved, inspect } = await editor(t)
  await inspect('Start Node', canvas.model)
  assert.ok(await reset.isDisabled())
  await field('Provider').selectOption('manual')
  await reset.click()
  assert.equal(await field('Model').inputValue(), canvas.model)
  assert.ok(await button('Undo').isDisabled())
  await field('Model').selectOption('')
  await button('Close').click()

  await button('Add node').click()
  await inspector.getByLabel('Title', { exact: true }).fill('Manual')
  await inspect(null, canvas.model)
  await button('Close').click()
  const handle = button('Start Node').getByTitle('Drag to connect')
  await handle.hover()
  const { x, y } = await handle.boundingBox()
  await page.mouse.down()
  await page.mouse.move(x + 100, y, { steps: 5 })
  await page.mouse.up()
  await inspect(null, canvas.model)
  assert.equal(await field('Reasoning').inputValue(), canvas.effort)
  assert.equal(await field('Speed mode').inputValue(), canvas.serviceTier)
  assert.equal(await field('Cyber access').inputValue(), canvas.cyberAccessProgram)

  const graph = await saved()
  assert.deepEqual(graph.modelSettings, canvas)
  assert.deepEqual(graph.nodes.map(node => node.modelSettings), [{}, undefined, undefined])
  assert.ok(graph.nodes.every(node => node.inheritedModelSettings === undefined))
  assert.deepEqual(graph.edges, [{ source: start.id, target: graph.nodes[2].id }])
  await open({ ...graph, modelSettings: { model: 'basic' } })
  await inspect('Manual', 'basic')
  await button('Close').click()
  await inspect('Untitled node', 'basic')
  await button('Close').click()
  await inspect('Start Node', '')
  await reset.click()
  assert.equal(await field('Model').inputValue(), 'basic')
  assert.equal((await saved()).nodes[0].modelSettings, undefined)
})

test('Reset removes a legacy node copy even when the inspector already shows the current canvas', async t => {
  const legacy = { model: 'basic' }
  const node = { ...start, modelSettings: legacy, inheritedModelSettings: legacy }
  const { field, reset, saved, inspect } = await editor(t, { ...initial, nodes: [node] })
  await inspect('Start Node', canvas.model)
  await reset.click()
  assert.deepEqual(await saved(), initial)
  assert.ok(await reset.isDisabled())
  await field('Reasoning').selectOption('medium')
  assert.deepEqual((await saved()).nodes[0].modelSettings, { ...canvas, effort: 'medium' })
})

test('Reset on an agent task returns to the owning project default and follows its changes', async t => {
  const agent = { ...start, agentCreated: true, title: 'Proposed', modelSettings: { model: 'basic' } }
  const { page, button, field, reset, saved, inspect } = await editor(t, { ...initial, nodes: [agent] })
  await inspect('Proposed', 'basic')
  await reset.click()
  assert.equal(await field('Model').inputValue(), 'agent')
  assert.ok(await reset.isDisabled())
  const graph = await saved()
  assert.equal(graph.nodes[0].modelSettings, undefined)
  await button('Close').click()
  await button('Settings').click()
  await button('Default Models').click()
  await page.getByRole('group', { name: 'Agent-Created Nodes' }).getByRole('button', { name: 'Reset' }).click()
  await button('Close settings').click()
  await inspect('Proposed', canvas.model)
  assert.deepEqual(await saved(), graph)
})
