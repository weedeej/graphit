// After npm run build, run node tests/canvas-mentions.test.mjs from the project root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { launchMentions } from './mention-bridge.mjs'

test('Quick Chat marks current and open canvases and sends only the selected references', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-mentions-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'profile')
  const website = join(root, 'Website')
  const reports = join(root, 'Reports')
  for (const folder of [profile, website, reports]) mkdirSync(folder)

  // The same title on two tabs makes the selected canvas identity matter.
  const canvases = [
    ['draft', 'website', 'Release Notes', 'Draft changes'],
    ['published', 'website', 'Release Notes', 'Summarize shipped changes'],
    ['backlog', 'website', 'Backlog', 'Prioritize issues'],
    ['forecast', 'reports', 'Forecast', 'Compare revenue'],
  ]
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [{ id: 'website', folder: website }, { id: 'reports', folder: reports }],
    canvases: canvases.map(([id]) => id), tabs: ['draft', 'published', 'forecast'], activeId: 'draft',
  }))
  for (const [id, projectId, title, instruction] of canvases) {
    const folder = join(profile, 'canvases', id)
    mkdirSync(folder, { recursive: true })
    const nodes = [{ id: 'task', title: 'Review', instruction, x: 0, y: 0 }]
    if (id === 'backlog') nodes.push({ id: 'archive', title: 'Archive', instruction: 'File closed tickets', x: 400, y: 0 })
    writeFileSync(join(folder, 'canvas.json'), JSON.stringify({
      id, projectId, graph: { title, nodes, edges: [] }, activity: [], progress: [],
    }))
  }

  const app = await launchMentions(profile, website)
  try {
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    const page = await app.firstWindow()
    const button = name => page.getByRole('button', { name, exact: true })
    const sidebar = page.getByRole('navigation', { name: 'Projects' })
    const showSidebar = async () => {
      if (!await sidebar.isVisible()) await button('Show sidebar').click()
    }
    await page.getByRole('tab', { selected: true }).waitFor()
    await showSidebar()
    const name = 'Quick Chat for Website'
    await button(name).click()
    const chat = page.getByRole('region', { name })
    const log = chat.getByRole('log')
    const input = chat.getByRole('textbox', { name: 'Message' })
    const list = chat.getByRole('listbox', { name: 'Canvases and nodes' })
    const option = (name, selected) => list.getByRole('option', { name, exact: true, selected })
    const sent = async turn => {
      await log.getByText('Received ' + turn, { exact: true }).waitFor()
      return readFileSync(join(website, 'input-' + turn), 'utf8')
    }

    await input.fill(' today')
    await input.press('Home')
    await input.pressSequentially('Review @')
    await list.waitFor()
    assert.equal(await list.getByRole('option').count(), 7)
    assert.ok(await option('Release Notes Current In tabs').isVisible())
    assert.ok(await option('Release Notes In tabs').isVisible())
    assert.ok(await option('Backlog').isVisible())
    assert.ok(await option('Archive').isVisible())
    await input.pressSequentially('re')
    assert.equal(await option('Backlog').count(), 0)
    await option('Release Notes In tabs').click()
    assert.equal(await input.inputValue(), 'Review @Release Notes today')
    await input.press('Enter')
    const review = await sent(1)
    assert.match(review, /Review @Release Notes today/)
    assert.match(review, /Summarize shipped changes/)
    assert.doesNotMatch(review, /Draft changes|Prioritize issues|Compare revenue/)
    assert.ok(await log.getByText('Review @Release Notes today', { exact: true }).isVisible())
    assert.doesNotMatch(await log.innerText(), /Summarize shipped changes/)

    await input.fill('Check @re')
    await input.press('ArrowDown')
    assert.ok(await option('Release Notes In tabs', true).isVisible())
    await input.press('ArrowUp')
    assert.ok(await option('Release Notes Current In tabs', true).isVisible())
    assert.equal(await input.inputValue(), 'Check @re')
    await input.fill('Check @back')
    await option('Backlog').waitFor()
    await input.press('Enter')
    assert.equal((await input.inputValue()).trim(), 'Check @Backlog')
    await input.press('Enter')
    const check = await sent(2)
    assert.match(check, /Prioritize issues/)
    assert.doesNotMatch(check, /Draft changes|Summarize shipped changes|Compare revenue/)

    await sidebar.getByRole('button', { name: 'Backlog' }).click()
    await page.getByRole('tab', { name: 'Backlog', selected: true }).waitFor()
    await showSidebar()
    await input.fill('Ask @')
    await option('Backlog Current In tabs').click()
    await input.press('ControlOrMeta+a')
    await input.press('Backspace')
    await input.fill('Ask @Backlog')
    await list.waitFor()
    await input.press('Escape')
    await list.waitFor({ state: 'hidden' })
    await input.press('Enter')
    assert.equal(await sent(3), 'Ask @Backlog')

    await input.fill('Inspect @arch')
    await option('Archive').click()
    await input.press('Enter')
    const node = await sent(4)
    assert.match(node, /Inspect @Archive/)
    assert.match(node, /File closed tickets/)
    assert.doesNotMatch(node, /Draft changes|Summarize shipped changes|Prioritize issues|Compare revenue/)
    assert.doesNotMatch(await log.innerText(), /File closed tickets/)
  } finally {
    await app.close()
  }
})
