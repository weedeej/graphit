// After npm run build, run node tests/node-mentions.test.mjs from the project root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { launchMentions } from './mention-bridge.mjs'

test('node title and instructions keep canvas and node mentions across restart and send selected context', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-node-mentions-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'profile')
  const website = join(root, 'Website')
  const reports = join(root, 'Reports')
  for (const folder of [profile, website, reports]) mkdirSync(folder)
  const canvases = [
    ['launch', 'website', 'Launch', [['Review', '']]],
    ['notes', 'website', 'Release Notes', [['Publish', 'List changes']]],
    ['guide', 'website', 'Style Guide', [['Proofread', 'Check grammar']]],
    ['backlog', 'website', 'Backlog', [
      ['Triage', 'Label issues'], ['Metrics', 'Count requests'], ['Archive', 'File closed tickets'],
    ]],
    ['forecast', 'reports', 'Forecast', [['Budget', 'Compare revenue']]],
  ]
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [{ id: 'website', folder: website }, { id: 'reports', folder: reports }],
    canvases: canvases.map(([id]) => id), tabs: ['launch', 'forecast'], activeId: 'launch',
  }))
  for (const [id, projectId, title, tasks] of canvases) {
    const folder = join(profile, 'canvases', id)
    mkdirSync(folder, { recursive: true })
    const nodes = tasks.map(([title, instruction], i) => ({ id: title, title, instruction, x: i * 400, y: 0 }))
    writeFileSync(join(folder, 'canvas.json'), JSON.stringify({
      id, projectId, graph: { title, nodes, edges: [] }, activity: [], progress: [],
    }))
  }

  async function session(name, check) {
    const app = await launchMentions(profile, website)
    try {
      assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
      const page = await app.firstWindow()
      await page.getByRole('button', { name, exact: true }).click()
      const title = page.getByLabel('Title', { exact: true })
      const instructions = page.getByLabel('Instructions', { exact: true })
      await check(page, title, instructions)
    } finally {
      await app.close()
    }
  }

  const task = 'Review @Release Notes with @Triage today'
  const details = 'Discuss @Archive\nCheck @Metrics against @Style Guide today'
  await session('Review', async (page, title, instructions) => {
    const list = page.getByRole('listbox', { name: 'Canvases and nodes' })
    const option = name => list.getByRole('option', { name, exact: true })
    await title.fill(' today')
    await title.press('Home')
    await title.pressSequentially('Review @')
    await option('Release Notes').waitFor()
    assert.ok(await option('Triage').isVisible())
    assert.equal(await option('Budget').count(), 0)
    assert.equal(await list.getByRole('option', { name: /Forecast/ }).count(), 0)
    await title.pressSequentially('rel')
    assert.equal(await option('Triage').count(), 0)
    await title.press('Enter')
    await title.pressSequentially('with @tria')
    await option('Triage').click()
    assert.equal(await title.inputValue(), task)

    await instructions.fill('qa@metrics')
    assert.equal(await list.count(), 0)
    await instructions.fill('Discuss @Archive')
    await option('Archive').waitFor()
    await instructions.press('Escape')
    await list.waitFor({ state: 'hidden' })
    await instructions.press('Enter')
    await instructions.pressSequentially('Check @met')
    await option('Metrics').waitFor()
    await instructions.press('Enter')
    await instructions.pressSequentially('against @sty')
    await option('Style Guide').click()
    await instructions.pressSequentially('today')
    assert.equal(await instructions.inputValue(), details)
  })

  await session(task, async (page, title, instructions) => {
    assert.equal(await title.inputValue(), task)
    assert.equal(await instructions.inputValue(), details)
    await page.getByRole('button', { name: 'Run', exact: true }).click()
    await page.getByRole('button', { name: /1 \/ 1/ }).waitFor()
    const prompt = readFileSync(join(website, 'input-1'), 'utf8')
    assert.ok(prompt.includes(task))
    assert.match(prompt, /Check @Metrics against @Style Guide today/)
    assert.match(prompt, /List changes/)
    assert.match(prompt, /Label issues/)
    assert.match(prompt, /Count requests/)
    assert.match(prompt, /Check grammar/)
    assert.doesNotMatch(prompt, /File closed tickets|Compare revenue/)
  })
})
