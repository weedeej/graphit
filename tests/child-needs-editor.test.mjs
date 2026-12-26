import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

const runtime = {
  kind: 'runtime', target: 'Live preview', producerIds: ['render'], reason: 'Exercise the preview in the app.',
}

async function editor(t, { needs, pending, runs } = {}) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const nodes = [
    { id: 'plan', title: 'Plan', instruction: 'Plan the work.', x: 0, y: 120 },
    { id: 'parse', title: 'Parser', instruction: 'Parse the file.', x: 414, y: 0 },
    { id: 'render', title: 'Renderer', instruction: 'Render the file.', x: 414, y: 240 },
    { id: 'check', title: 'Check', instruction: 'Test the result.', x: 828, y: 120, ...(needs && { needs }) },
  ]
  if (pending) for (const node of nodes) node.pending = true
  await installCanvas(page, {
    title: 'Preview', nodes,
    edges: [
      { source: 'plan', target: 'parse' }, { source: 'plan', target: 'render' },
      { source: 'parse', target: 'check' }, { source: 'render', target: 'check' },
    ],
  }, runs)
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const button = (name, panel = page) => panel.getByRole('button', { name, exact: true })
  const savedNeeds = () => page.evaluate(() => window.saved.nodes.find(node => node.id === 'check').needs)
  return { page, inspector, button, savedNeeds }
}

test('a child can declare and revise needs using only direct producers and complete drafts', async t => {
  const { inspector, button, savedNeeds } = await editor(t)
  const kind = inspector.getByRole('combobox', { name: 'Kind' })
  const producer = name => inspector.getByRole('checkbox', { name, exact: true })
  const field = name => inspector.getByRole('textbox', { name, exact: true })
  const save = button('Save need')
  await button('Plan').click()
  await inspector.waitFor()
  assert.equal(await button('Add need').count(), 0)
  await button('Close', inspector).click()
  await button('Check').click()
  await button('Add need').click()
  await kind.selectOption({ label: 'Source' })
  assert.equal(await producer('Plan').count(), 0)
  const source = { kind: 'source', producerIds: ['parse', 'render'], reason: 'Compare the interfaces.' }
  await field('Reason').fill(source.reason)
  assert.ok(await save.isDisabled())
  await producer('Parser').check()
  await producer('Renderer').check()
  await field('Reason').fill('  ')
  assert.ok(await save.isDisabled())
  await field('Reason').fill(source.reason)
  await save.click()
  assert.deepEqual(await savedNeeds(), [source])

  await button('Edit need').click()
  await kind.selectOption({ label: 'Built artifact' })
  await producer('Parser').uncheck()
  await field('Artifact').fill('  ')
  assert.ok(await save.isDisabled())
  await field('Artifact').fill('preview.js')
  await save.click()
  const artifact = { kind: 'artifact', target: 'preview.js', producerIds: ['render'], reason: source.reason }
  assert.deepEqual(await savedNeeds(), [artifact])

  await button('Add need').click()
  await kind.selectOption({ label: 'Loaded capability' })
  await producer('Renderer').check()
  await field('Reason').fill(runtime.reason)
  assert.ok(await save.isDisabled())
  await field('Capability').fill(runtime.target)
  await save.click()
  await field('Instructions').fill('Check the revised result.')
  assert.deepEqual(await savedNeeds(), [artifact, runtime])
})

test('a required producer stays connected until the child releases it', async t => {
  const { page, inspector, button, savedNeeds } = await editor(t, { needs: [runtime] })
  const link = page.getByLabel('Edge from render to check', { exact: true })
  const warning = page.getByRole('alert').filter({ hasText: /needs.*producer/ })
  await link.click()
  await button('Remove connection').click()
  await warning.waitFor()
  await inspector.getByText(runtime.reason).waitFor()
  assert.ok(await link.isVisible())
  await button('Dismiss', warning).click()
  await button('Close', inspector).click()

  await button('Renderer').click()
  await button('Delete node').click()
  await warning.waitFor()
  await inspector.getByText(runtime.reason).waitFor()
  assert.ok(await button('Renderer').isVisible())
  assert.ok(await link.isVisible())
  await button('Edit need').click()
  await inspector.getByRole('textbox', { name: 'Reason' }).fill('Discard this change.')
  await button('Cancel').click()
  await inspector.getByText(runtime.reason).waitFor()
  await button('Remove need').click()
  assert.equal(await savedNeeds(), undefined)
  await button('Close', inspector).click()
  await button('Renderer').click()
  await button('Delete node').click()
  await button('Renderer').waitFor({ state: 'hidden' })
})

for (const state of ['pending', 'running']) {
  test('a ' + state + ' child shows its declared need without editing controls', async t => {
    const { page, inspector, button } = await editor(t, {
      needs: [runtime], pending: state === 'pending', runs: state === 'running' ? [['pause']] : [],
    })
    if (state === 'running') {
      await button('Run').click()
      await button('Stop').waitFor()
    }
    await button('Check').click()
    if (state === 'pending') await button('Accept node').waitFor()
    await inspector.getByText(runtime.reason).waitFor()
    for (const detail of ['Loaded capability', runtime.target, 'Renderer']) {
      assert.ok(await inspector.getByText(detail).isVisible(), detail)
    }
    for (const name of ['Add need', 'Edit need', 'Remove need']) assert.equal(await button(name).count(), 0)
    if (state === 'running') await page.evaluate(() => window.finishRun())
  })
}
