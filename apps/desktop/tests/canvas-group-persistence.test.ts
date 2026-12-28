// node_modules/.bin/esbuild tests/canvas-group-persistence.test.ts --bundle --platform=node --packages=external | node
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { build, type OutputFile } from 'esbuild'
import { chromium, type Browser } from 'playwright-core'
import { LibraryStore } from '../src/library'
import type { Graphit } from '../src/shared'
import { example, seedExample } from './example.mjs'

const [start, docs, structure, brief] = example.nodes
const pair = [docs, structure]
const trio = [...pair, brief]

async function setup(t: TestContext) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-groups-')))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const { outputFiles } = await build({
    entryPoints: ['src/renderer.tsx'], bundle: true, write: false, outdir: '.', loader: { '.woff2': 'dataurl' },
  })
  const browser = await chromium.launch()
  t.after(() => browser.close())
  return { profile, reopen: () => open(browser, profile, outputFiles) }
}

// Open a fresh renderer and store each time. Only the canvas files survive a reopen.
async function open(browser: Browser, profile: string, files: OutputFile[]) {
  const store = new LibraryStore(profile)
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.exposeFunction('setTabs', store.setTabs.bind(store))
  await page.exposeFunction('setCanvasGroups', store.setCanvasGroups.bind(store))
  const save: Graphit['save'] = async (graph, id, groups) => store.edit(id, graph, groups)
  await page.exposeFunction('save', save)
  await page.evaluate(data => {
    type Bridge = Pick<Graphit, 'setTabs' | 'setCanvasGroups' | 'save'>
    const { setTabs, setCanvasGroups, save } = window as typeof window & Bridge
    const graphit: Partial<Graphit> = {
      load: async () => data, setTabs, setCanvasGroups, save,
      onProgress: () => () => {}, onChatProgress: () => () => {},
    }
    Object.assign(window, { graphit })
  }, store.data)
  await page.addStyleTag({ content: files.find(file => file.path.endsWith('.css'))!.text })
  await page.addScriptTag({ content: files.find(file => file.path.endsWith('.js'))!.text })

  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  const frame = (members: typeof pair) => page.getByRole('group', {
    name: members.map(node => node.title).join(' · '), exact: true,
  })
  async function group(members: typeof pair) {
    await page.getByTestId('rf__minimap').waitFor()
    const top = (await button(docs.title).boundingBox())!
    const bottom = (await button(structure.title).boundingBox())!
    const right = (await button(members.at(-1)!.title).boundingBox())!
    await page.mouse.move(top.x - 20, top.y - 20)
    await page.mouse.down()
    await page.mouse.move(right.x + right.width + 20, bottom.y + bottom.height + 20, { steps: 5 })
    await page.mouse.up()
    await button('Group selected nodes').click()
    await frame(members).getByRole('button', { name: 'Collapse group' }).waitFor()
  }
  await page.getByTestId('rf__minimap').waitFor()
  return { page, store, button, tab, frame, group }
}

test('expanding a saved collapsed group after reopening fits all revealed tasks on the canvas', async t => {
  const { profile, reopen } = await setup(t)
  seedExample(profile, profile)
  const store = new LibraryStore(profile)
  store.setCanvasGroups(store.data.activeId, [{ id: 'all', ids: example.nodes.map(node => node.id), collapsed: true }])
  const { page, button } = await reopen()
  await button('Expand group').click()
  const canvas = (await page.getByRole('application').boundingBox())!
  await t.waitFor(async () => {
    for (const node of example.nodes) {
      const box = (await button(node.title).boundingBox())!
      assert.ok(box.x >= canvas.x && box.x + box.width <= canvas.x + canvas.width &&
        box.y >= canvas.y && box.y + box.height <= canvas.y + canvas.height, node.title + ' is outside the canvas')
    }
  })
})

test('older canvases with identical tasks keep independent groups, edits and run progress across tabs and reopen', async t => {
  const { profile, reopen } = await setup(t)
  const project = { id: 'project', folder: profile }
  const tabs = ['First', 'Second']
  writeFileSync(join(profile, 'library.json'), JSON.stringify({ projects: [project], canvases: tabs, tabs, activeId: 'First' }))
  for (const id of tabs) {
    const folder = join(profile, 'canvases', id)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'canvas.json'), JSON.stringify({
      id, projectId: project.id, graph: { ...example, title: id }, progress: [], activity: [],
    }))
  }
  const initial = new LibraryStore(profile)
  initial.begin('First', 'run')
  initial.checkpoint('First', { nodeId: start.id, status: 'completed', output: 'Found files.' })
  initial.checkpoint('First', { nodeId: docs.id, status: 'completed', output: 'Read the guide.' })
  initial.interrupt('First')
  let app = await reopen()
  assert.equal(await app.button('Ungroup').count(), 0)
  await app.group(pair)
  await app.button('Collapse group').click()
  await app.tab('Second').click()
  await app.button(docs.title).waitFor()
  assert.equal(await app.button('Ungroup').count(), 0)
  await app.group(trio)
  await app.button('Collapse group').click()
  await app.button('Expand group').click()
  await app.tab('First').click()
  await app.frame(pair).getByRole('button', { name: 'Expand group' }).waitFor()
  for (const node of pair) await app.button(node.title).waitFor({ state: 'hidden' })
  await app.button(brief.title).waitFor()
  await app.page.close()

  app = await reopen()
  for (const id of tabs) {
    const restored = app.store.canvas(id)
    const before = initial.canvas(id)
    assert.deepEqual(restored.graph, before.graph)
    assert.deepEqual(restored.run, before.run)
    assert.deepEqual(restored.progress, before.progress)
  }
  await app.frame(pair).getByRole('button', { name: 'Expand group' }).waitFor()
  await app.button('Resume').waitFor()
  await app.button('Ungroup').click()
  await app.button(docs.title).waitFor()
  await app.tab('Second').click()
  await app.frame(trio).getByRole('button', { name: 'Collapse group' }).waitFor()
  await app.button(brief.title).click()
  await app.page.keyboard.press('Delete')
  await app.frame(pair).waitFor()
  await app.page.close()

  app = await reopen()
  await app.frame(pair).waitFor()
  assert.equal(await app.button(brief.title).count(), 0)
  const beforeDeletion = structuredClone(app.store.canvas('Second'))
  await app.button(docs.title).click()
  await app.page.keyboard.press('Delete')
  await app.button('Ungroup').waitFor({ state: 'hidden' })
  assert.deepEqual(new LibraryStore(profile).canvas('Second').groups ?? [], [])
  await app.button('Undo').click()
  await app.frame(pair).getByRole('button', { name: 'Collapse group' }).waitFor()
  await app.button(docs.title).waitFor()
  const undone = new LibraryStore(profile).canvas('Second')
  assert.deepEqual(undone.graph, beforeDeletion.graph)
  assert.deepEqual(undone.groups, beforeDeletion.groups)
  await app.button('Redo').click()
  await app.button(docs.title).waitFor({ state: 'hidden' })
  await app.button('Ungroup').waitFor({ state: 'hidden' })
  await app.tab('First').click()
  await app.button(brief.title).waitFor()
  assert.equal(await app.button('Ungroup').count(), 0)
  const saved = new LibraryStore(profile)
  assert.deepEqual(saved.canvas('Second').groups ?? [], [])
  assert.deepEqual(saved.canvas('Second').graph, {
    title: 'Second', nodes: [start, structure], edges: [{ source: start.id, target: structure.id }],
  })
  assert.deepEqual(saved.canvas('First').graph, initial.canvas('First').graph)
  assert.deepEqual(saved.begin('First', 'resume'), initial.canvas('First').progress)
})
