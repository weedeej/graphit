// Run node tests/canvas-model-recovery.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
    export { prepareRun } from './plan'
    export { resolveModelSettings } from './model-preferences'
  ` },
  bundle: true, write: false, platform: 'node',
})
const module = {}
compileFunction(host.outputFiles[0].text, ['require', 'module'])(createRequire(import.meta.url), module)
const { LibraryStore, prepareRun, resolveModelSettings } = module.exports

const basic = { model: 'basic', effort: 'low' }
const advanced = { model: 'advanced', effort: 'medium' }
const override = { model: 'advanced', effort: 'high' }
const release = {
  title: 'Release', startId: 'plan', modelSettings: basic,
  nodes: [
    { id: 'plan', title: 'Plan', instruction: 'Plan the release.', x: 0, y: 256, modelSettings: basic },
    { id: 'draft', title: 'Draft', instruction: 'Draft the notes.', x: 414, y: 0 },
    { id: 'review', title: 'Review', instruction: 'Review the changes.', x: 414, y: 256, modelSettings: override },
    { id: 'archive', title: 'Archive', instruction: 'Archive the plan.', x: 414, y: 512, modelSettings: basic },
    { id: 'proof', title: 'Proof', instruction: 'Proofread the draft.', x: 828, y: 0, modelSettings: override },
    { id: 'summary', title: 'Summary', instruction: 'Summarize the review.', x: 828, y: 256 },
  ],
  edges: [
    { source: 'plan', target: 'draft' }, { source: 'plan', target: 'review' }, { source: 'plan', target: 'archive' },
    { source: 'draft', target: 'proof' }, { source: 'review', target: 'summary' },
  ],
}

test('saved canvas model edits and node Reset agree with Resume through history and reopen', async t => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-model-recovery-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  let store = new LibraryStore(profile)
  const { id } = store.newCanvas(store.openProject(profile).project.id)
  const doc = () => store.canvas(id)
  store.edit(id, release)
  store.begin(id, 'run')
  for (const { id: nodeId } of release.nodes) {
    const attemptId = 'attempt-' + nodeId
    store.activity(id, { id: attemptId + ':log', nodeId, kind: 'commentary', text: 'Worked on ' + nodeId })
    store.checkpoint(id, { nodeId, status: 'completed', output: 'Saved ' + nodeId },
      doc().run.dispatchId, { nodeId, attemptId, status: 'completed' })
  }
  store.interrupt(id)
  const { progress, activity, usageAttempts } = structuredClone(doc())
  const notes = store.newCanvas(doc().projectId, override)
  // The two canvases have a task ID in common but own separate checkpoints.
  store.edit(notes.id, { ...notes.graph, title: 'Notes', startId: 'draft', nodes: [release.nodes[1]] })
  store.begin(notes.id, 'run')
  store.checkpoint(notes.id, { nodeId: 'draft', status: 'completed', output: 'Separate notes' })
  store.interrupt(notes.id)
  store.setTabs([id, notes.id], id)

  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
  await installCanvas(page, release)
  await page.exposeFunction('loadLibrary', () => store.data)
  await page.exposeFunction('saveCanvas', (graph, id, groups) => store.edit(id, graph, groups))
  await page.exposeFunction('saveTabs', (tabs, active) => store.setTabs(tabs, active))
  await page.exposeFunction('startRun', (graph, id, mode) => {
    store.edit(id, graph)
    store.begin(id, mode)
    store.stop(id) // Inspect the approved inputs without starting provider work.
    return store.canvas(id).run
  })
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  async function reopen() {
    store = new LibraryStore(profile)
    await page.goto('https://graphit.test/')
    await page.evaluate(() => {
      window.graphit.connect = window.graphit.load = window.loadLibrary
      window.graphit.save = window.saveCanvas
      window.graphit.setTabs = window.saveTabs
      window.graphit.run = window.startRun
      window.graphit.listProviders = async () => []
      window.graphit.listModels = async () => ({
        defaults: { model: 'basic', effort: 'low' },
        models: [
          { model: 'basic', displayName: 'Basic', efforts: ['low'], defaultEffort: 'low' },
          { model: 'advanced', displayName: 'Advanced', efforts: ['medium', 'high'], defaultEffort: 'medium' },
        ],
      })
    })
    await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
    await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
    await page.getByTestId('rf__minimap').waitFor()
  }
  const button = name => page.getByRole('button', { name, exact: true })
  const toolbar = button('Canvas model settings')
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const picker = inspector.getByRole('dialog', { name: 'Model settings' })
  const field = name => picker.getByRole('combobox', { name, exact: true })
  async function inspect(node, settings, { reset, retry } = {}) {
    await button(node.title).click()
    assert.ok(await inspector.getByRole('log').getByText('Worked on ' + node.id).isVisible())
    if (retry !== undefined) {
      const action = button('Retry node')
      assert.equal(await action.isVisible(), retry, 'Retry for ' + node.title)
      if (retry) assert.ok(await action.isEnabled())
    }
    await button('Model settings').click()
    assert.equal(await field('Model').inputValue(), settings.model)
    assert.equal(await field('Reasoning').inputValue(), settings.effort)
    if (reset) await picker.getByRole('button', { name: 'Reset' }).click()
    await page.keyboard.press('Escape')
    await inspector.getByRole('button', { name: 'Close' }).click()
  }
  async function check(canvas, manual, kept, all = false) {
    await t.waitFor(() => {
      assert.deepEqual(doc().graph.modelSettings, canvas)
      assert.deepEqual(doc().graph.nodes.find(n => n.id === 'review').modelSettings, manual)
    })
    const { graph } = doc()
    assert.match(await toolbar.innerText(), new RegExp(canvas.model + '.*' + canvas.effort, 'is'))
    const plan = prepareRun(graph, doc().progress, 'resume', doc().run)
    const retained = progress.filter(p => kept.includes(p.nodeId))
    assert.deepEqual(doc().progress, retained)
    assert.deepEqual(plan.retained, retained)
    assert.deepEqual(plan.pending.map(n => n.id), release.nodes.filter(n => !kept.includes(n.id)).map(n => n.id))
    assert.deepEqual(doc().activity, activity)
    assert.deepEqual(doc().usageAttempts, usageAttempts)
    for (const node of plan.order) {
      const status = kept.includes(node.id) ? 'Completed' : 'Ready'
      assert.ok(await button(node.title).getByTitle(status, { exact: true }).isVisible(), node.title + ' ' + status)
      assert.equal(await button(node.title).getByText('Saved ' + node.id).isVisible(), kept.includes(node.id))
      const choice = node.id === 'review' ? manual : release.nodes.find(n => n.id === node.id).modelSettings
      assert.deepEqual(node.modelSettings, choice)
      const settings = resolveModelSettings({ kind: 'node', graph, node })
      assert.deepEqual(settings, choice ?? canvas)
      if (all) {
        // Among stale results, only inherited attempts with completed parents can be retried.
        const retry = kept.includes(node.id) || node.id === 'draft' || (node.id === 'summary' && kept.includes('review'))
        await inspect(node, settings, { retry })
      } else if (node.id === 'draft' || node.id === 'review') await inspect(node, settings)
    }
  }

  await reopen()
  const original = structuredClone(doc())
  const other = structuredClone(store.canvas(notes.id))
  await page.getByRole('tab', { name: 'Notes', exact: true }).click()
  await t.waitFor(() => assert.equal(store.data.activeId, notes.id))
  assert.match(await toolbar.innerText(), /advanced.*high/is)
  assert.ok(await button('Draft').getByTitle('Completed').isVisible())
  await page.getByRole('tab', { name: 'Release', exact: true }).click()
  await t.waitFor(() => assert.equal(store.data.activeId, id))
  assert.deepEqual(doc(), original)
  assert.deepEqual(store.canvas(notes.id), other)
  await check(basic, override, release.nodes.map(n => n.id), true)

  await toolbar.click()
  await page.getByRole('combobox', { name: 'Model', exact: true }).selectOption('advanced')
  await page.keyboard.press('Escape')
  await check(advanced, override, ['plan', 'review', 'archive'], true)
  await inspect(doc().graph.nodes.find(n => n.id === 'review'), override, { reset: true })
  const kept = ['plan', 'archive']
  await check(advanced, undefined, kept)
  await button('Undo').click()
  await check(advanced, override, kept)
  await button('Undo').click()
  await check(basic, override, kept)
  await button('Redo').click()
  await check(advanced, override, kept)
  await button('Redo').click()
  await check(advanced, undefined, kept)
  await reopen()
  await check(advanced, undefined, kept, true)
  assert.deepEqual(store.canvas(notes.id), other)
  const expected = structuredClone(doc())
  await button('Draft').click()
  for (const [action, mode] of [['Retry node', { retry: 'draft' }], ['Resume', 'resume']]) {
    await button(action).click()
    await t.waitFor(() => assert.deepEqual(doc().run.mode, mode))
    assert.equal(doc().run.status, 'stopped')
    assert.deepEqual(doc().run.graph, expected.graph)
    assert.deepEqual(doc().progress, expected.progress)
    assert.deepEqual(doc().activity, activity)
  }
})
