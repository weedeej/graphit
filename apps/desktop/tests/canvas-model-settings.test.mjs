// Run node tests/canvas-model-settings.test.mjs with Playwright Chromium installed.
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
const start = { id: 'start', title: '', instruction: '', x: 0, y: 0 }
const release = {
  title: 'Release', startId: start.id, nodes: [start], edges: [],
  modelSettings: { model: 'advanced', effort: 'medium' },
}

async function editor(t, viewport = { width: 1920, height: 1080 }) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport })
  await installCanvas(page, release)
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.evaluate(async () => {
    const session = await window.graphit.load()
    const [first] = session.canvases
    const graph = { ...first.graph, title: 'Notes', modelSettings: { model: 'basic', effort: 'low' } }
    session.canvases.push({ ...first, id: 'notes', graph })
    session.tabs.push('notes')
    window.graphit.connect = async () => session
    window.saves = {}
    window.graphit.save = async (next, id) => { window.saves[id] = structuredClone(next) }
    window.graphit.listProviders = async () => []
    window.graphit.listModels = async () => ({
      defaults: { model: 'basic', effort: 'low' },
      models: [
        { model: 'basic', displayName: 'Basic', efforts: ['low'], defaultEffort: 'low', serviceTiers: [], cyber: [] },
        { model: 'advanced', displayName: 'Advanced', efforts: ['medium', 'high'], defaultEffort: 'medium',
          serviceTiers: [{ id: 'priority', name: 'Fast' }], cyber: ['standard'] },
      ],
    })
  })
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const button = name => page.getByRole('button', { name, exact: true })
  const toolbar = button('Canvas model settings')
  const picker = page.getByRole('dialog', { name: 'Canvas model settings' })
  const field = name => picker.getByRole('combobox', { name, exact: true })
  const saved = () => page.evaluate(() => window.saves)
  return { page, button, toolbar, picker, field, saved }
}

test('toolbar follows each canvas and only commits deliberate choices to its own history', async t => {
  const { page, button, toolbar, picker, field, saved } = await editor(t)
  const tab = name => page.getByRole('tab', { name, exact: true })
  assert.match(await toolbar.innerText(), /advanced.*medium/is)
  await toolbar.click()
  await field('Provider').selectOption('manual')
  await tab('Notes').click()
  await picker.waitFor({ state: 'hidden' })
  assert.match(await toolbar.innerText(), /basic.*low/is)
  await toolbar.click()
  assert.equal(await field('Model').inputValue(), 'basic')
  assert.deepEqual(await saved(), {})

  await field('Model').selectOption('advanced')
  await field('Reasoning').selectOption('high')
  await field('Speed mode').selectOption('priority')
  await field('Cyber access').selectOption('standard')
  await page.keyboard.press('Escape')
  const settings = { model: 'advanced', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'standard' }
  const notes = { ...release, title: 'Notes', modelSettings: settings }
  assert.deepEqual(await saved(), { notes })
  assert.match(await toolbar.innerText(), /advanced.*high.*fast.*standard/is)
  assert.match(await toolbar.getAttribute('title'), /fast.*standard/is)

  await tab('Release').click()
  assert.match(await toolbar.innerText(), /advanced.*medium/is)
  assert.ok(await button('Undo').isDisabled())
  await tab('Notes').click()
  assert.match(await toolbar.innerText(), /advanced.*high/is)
  await toolbar.click()
  await picker.getByRole('button', { name: 'Reset' }).click()
  await page.keyboard.press('Escape')
  assert.equal((await saved()).notes.modelSettings, undefined)
  await button('Undo').click()
  assert.match(await toolbar.innerText(), /advanced.*high/is)
  assert.deepEqual(await saved(), { notes })
  await button('Redo').click()
  assert.equal((await saved()).notes.modelSettings, undefined)
  assert.match(await toolbar.innerText(), /basic.*low/is)
  assert.doesNotMatch(await toolbar.innerText(), /advanced|high/i)
})

test('compact canvas controls work beside an inspector and node Reset follows a live canvas change', async t => {
  const { page, button, toolbar, picker, field, saved } = await editor(t, { width: 740, height: 480 })
  await button('Start Node').click()
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const nodePicker = inspector.getByRole('dialog', { name: 'Model settings' })
  const model = nodePicker.getByRole('combobox', { name: 'Model', exact: true })
  await button('Model settings').click()
  assert.equal(await model.inputValue(), 'advanced')
  await model.selectOption('basic')
  await page.keyboard.press('Escape')

  for (const name of ['Fit graph', 'Add node']) await button(name).click({ trial: true })
  await toolbar.click({ trial: true })
  await toolbar.press('Enter')
  await field('Reasoning').selectOption('high')
  await page.keyboard.press('Escape')
  await picker.waitFor({ state: 'hidden' })
  assert.ok(await toolbar.evaluate(button => button === document.activeElement))
  assert.ok(await inspector.isVisible())
  assert.match(await toolbar.getAttribute('title'), /advanced.*high/is)
  await button('Model settings').click()
  assert.equal(await model.inputValue(), 'basic')
  await nodePicker.getByRole('button', { name: 'Reset' }).click()
  assert.equal(await model.inputValue(), 'advanced')
  assert.equal(await nodePicker.getByRole('combobox', { name: 'Reasoning' }).inputValue(), 'high')
  assert.deepEqual((await saved()).canvas, { ...release, modelSettings: { model: 'advanced', effort: 'high' } })
})
