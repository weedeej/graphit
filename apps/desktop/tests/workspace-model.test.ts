// node_modules/.bin/esbuild tests/workspace-model.test.ts --bundle --platform=node --packages=external | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { LibraryStore } from '../src/library'
import { chooseCanvasModel, chooseModel, inheritedSelection, resolveModelSettings } from '../src/model-preferences'
import type { Graph, Graphit, ModelSettings } from '../src/shared'
import { example } from './example.mjs'

const choice = { model: 'advanced', effort: 'high', serviceTier: 'priority', cyberAccessProgram: 'standard' } as const

function setup(t: TestContext, legacyChoice?: ModelSettings) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-workspace-model-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const open = () => new LibraryStore(profile)
  const store = open()
  const { id } = store.newCanvas(store.openProject(profile).project.id)
  const graph = structuredClone(example)
  Object.assign(graph.nodes[0], inheritedSelection(legacyChoice ?? { model: 'legacy' }))
  graph.nodes[1].modelSettings = {}
  Object.assign(graph.nodes[2], inheritedSelection(legacyChoice ?? { model: 'another' }))
  Object.assign(graph.nodes[3], inheritedSelection(legacyChoice))
  store.edit(id, graph)
  store.begin(id, 'run')
  const results = graph.nodes.map(({ id }) => ({ nodeId: id, status: 'completed' as const, output: 'Saved ' + id }))
  for (const result of results) store.checkpoint(id, result)
  return { store, open, id, graph, results }
}

async function workspace(t: TestContext, store: LibraryStore) {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }))
  await page.goto('https://graphit.test/')
  const save: Graphit['save'] = async (graph, id, groups) => store.edit(id, graph, groups)
  await page.exposeFunction('save', save)
  await page.exposeFunction('reviewCanvas', store.reviewCanvas.bind(store))
  await page.exposeFunction('newCanvas', store.newCanvasForProject.bind(store))
  await page.exposeFunction('setTabs', store.setTabs.bind(store))
  await page.evaluate(data => { Object.assign(window, data) }, { initial: store.data, choice })
  // Bind the public workspace actions to a test host, using the same graph bridge as the editor.
  const { outputFiles } = await build({
    bundle: true, write: false, jsx: 'automatic',
    stdin: {
      resolveDir: join(process.cwd(), 'src'), loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client'
        import { useWorkspace } from './workspace'
        window.graphit = {
          save, reviewCanvas, newCanvas, setTabs, onProgress: () => () => {},
          onCanvasEdited(callback) {
            const receive = event => callback(...event.detail)
            window.addEventListener('canvas-edited', receive)
            return () => window.removeEventListener('canvas-edited', receive)
          },
        }
        localStorage.setItem('graphit.modelSettings.' + initial.projects[0].id, JSON.stringify({ model: 'unrelated' }))
        function Host() {
          const app = useWorkspace(initial)
          const doc = app.documents.find(doc => doc.id === app.activeId)
          return <>
            <button onClick={() => app.setCanvasModel(doc, choice)}>Choose</button>
            <button onClick={() => app.setCanvasModel(doc, { provider: 'incomplete' })}>Incomplete</button>
            <button onClick={() => app.setCanvasModel(doc)}>Reset</button>
            <button onClick={() => app.travel(doc, true)}>Undo</button>
            <button onClick={() => app.travel(doc, false)}>Redo</button>
            <button onClick={() => app.choose(doc.projectId)}>New</button>
            <button onClick={() => app.review(doc, 'reject', doc.graph.startId)}>Reject start</button>
            <button onClick={() => app.review(doc, 'accept', doc.graph.startId)}>Accept start</button>
            <button onClick={() => app.review(doc, 'accept')}>Accept remaining</button>
            <button onClick={() => {
              app.editGraph(doc, { ...doc.graph, title: 'My title' })
              app.update(doc.id, current => ({ ...current, selection: 'files' }))
              app.changeComposer(doc.id, doc.progress[0], { text: 'Local draft', mentions: [], error: 'Not sent' })
            }}>Edit locally</button>
            <output data-selection={doc.selection}>{JSON.stringify({ graph: doc.graph, progress: doc.progress })}</output>
            {app.error && <div role="alert">{app.error}</div>}
          </>
        }
        createRoot(document.querySelector('main')).render(<Host />)
      `,
    },
  })
  await page.addScriptTag({ content: outputFiles[0].text })
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const current = async () => JSON.parse(await page.locator('output').innerText())
  return { page, click, current }
}

test('a checkpoint withdrawal preserves the open graph, selection, surviving draft and Undo history', async t => {
  const { store, graph, id } = setup(t)
  const { page, click, current } = await workspace(t, store)
  await click('Edit locally')
  await t.waitFor(() => assert.equal(store.canvas(id).graph.title, 'My title'))
  const draft = await current()
  assert.equal(draft.progress[0].composer.text, 'Local draft')

  const changed = structuredClone(graph)
  changed.nodes[1].instruction = 'Review the new docs.'
  store.edit(id, changed)
  await page.evaluate(canvas => window.dispatchEvent(new CustomEvent('canvas-edited', {
    detail: [canvas, 'checkpoints'],
  })), store.canvas(id))
  const progress = [draft.progress[0], draft.progress[2]]
  await t.waitFor(async () => assert.deepEqual(await current(), { graph: draft.graph, progress }))
  assert.equal(await page.locator('output').getAttribute('data-selection'), 'files')
  await click('Undo')
  assert.deepEqual(await current(), { graph, progress })
})

test('workspace model edits, Undo, Redo and Reset leave stale results cleared and determine the next canvas choice', async t => {
  const { store, open, id, graph, results } = setup(t)
  const { page, click, current } = await workspace(t, store)
  assert.deepEqual(await current(), { graph, progress: results })
  const changed = chooseCanvasModel(graph, choice)
  async function check(action: string, expected: Graph) {
    await click(action)
    assert.deepEqual(await current(), { graph: expected, progress: [] })
    await t.waitFor(() => assert.deepEqual(store.canvas(id).graph, expected))
    const saved = open().canvas(id)
    assert.deepEqual(saved.graph, expected)
    assert.deepEqual(saved.run?.graph, graph)
    assert.deepEqual(saved.progress, [])
  }
  await check('Choose', changed)
  await click('Incomplete')
  await page.getByRole('alert').filter({ hasText: /invalid model/i }).waitFor()
  await check('Undo', graph)
  await check('Redo', changed)
  await check('Reset', chooseCanvasModel(changed))
  await check('Undo', changed)
  await click('New')
  await t.waitFor(() => assert.notEqual(store.data.activeId, id))
  const created = open().canvas(store.data.activeId).graph
  await t.waitFor(async () => assert.deepEqual((await current()).graph, created))
  assert.deepEqual(created.modelSettings, choice)
  assert.deepEqual(resolveModelSettings({ kind: 'node', graph: created, node: created.nodes[0] }), choice)
})

test('Undo and Redo preserve individual and whole proposal decisions without reviving a browser model', async t => {
  const { store, open } = setup(t)
  const { id } = store.proposeCanvas(store.data.projects[0].id, {
    title: 'Proposed', nodes: [
      { id: 'plan', title: 'Plan', instruction: 'Prepare a plan.' },
      { id: 'review', title: 'Review', instruction: 'Check the plan.' },
    ], edges: [{ source: 'plan', target: 'review' }],
  })
  store.setTabs(store.data.tabs, id)
  const { click, current } = await workspace(t, store)
  const preferences = { agentNode: { model: 'agent' } }
  async function check(action: string, decisions: string[], expected?: typeof choice) {
    await click(action)
    await t.waitFor(async () => {
      const graph: Graph = (await current()).graph
      assert.deepEqual(graph.nodes.map(node => node.pending ? 'pending' : node.rejected ? 'rejected' : 'accepted'), decisions)
      assert.deepEqual(graph.modelSettings, expected)
      assert.deepEqual(store.canvas(id).graph, graph)
    })
    const graph = store.canvas(id).graph
    for (const node of graph.nodes) {
      assert.deepEqual(resolveModelSettings({ kind: 'node', graph, node }), expected)
      assert.deepEqual(resolveModelSettings({ kind: 'node', graph, node, preferences }), preferences.agentNode)
    }
  }
  await check('Choose', ['pending', 'pending'], choice)
  await check('Reject start', ['rejected', 'pending'], choice)
  await check('Accept remaining', ['rejected', 'accepted'], choice)
  await check('Undo', ['rejected', 'accepted'])
  await check('Accept start', ['accepted', 'accepted'])
  await check('Redo', ['accepted', 'accepted'], choice)
  assert.deepEqual(open().canvas(id).graph, (await current()).graph)
})

test('a direct node Reset still invalidates that branch even after restoring an old inherited copy', t => {
  // Retiring and restoring identical inherited copies leaves the original checkpoints usable.
  const { id, store, graph, open, results } = setup(t, choice)
  store.edit(id, chooseCanvasModel(graph, choice))
  assert.deepEqual(open().canvas(id).progress, results)
  store.edit(id, graph)
  assert.deepEqual(open().canvas(id).progress, results)
  const reset = { ...graph, nodes: graph.nodes.with(2, chooseModel(graph.nodes[2])) }
  store.edit(id, reset)
  assert.deepEqual(open().canvas(id).progress, [results[0], results[1]])
})

test('pending proposals permit canvas choices without permitting direct changes to pending nodes', t => {
  const { store, open } = setup(t)
  const { id, graph } = store.proposeCanvas(store.data.projects[0].id, {
    title: 'Proposed', nodes: [{ id: 'task', title: 'Task', instruction: 'Review.' }], edges: [],
  })
  const changed = chooseCanvasModel(graph, choice)
  store.edit(id, changed)
  assert.deepEqual(open().canvas(id).graph, changed)
  const edited = { ...changed, nodes: [chooseModel(changed.nodes[0], {})] }
  assert.throws(() => store.edit(id, edited), /pending/i)
})
