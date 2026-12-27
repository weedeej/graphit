// After building, run node tests/sidebar-progress.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const node = (id, title, x = 0, y = 0) => ({ id, title, instruction: title, x, y })
const done = (nodeId, output) => ({ nodeId, status: 'completed', output })
const now = Date.now()

async function sidebar(t, canvases, runs = [], prompts = [], { viewport, projects, chats = [] } = {}) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport })
  await page.clock.setFixedTime(now)
  await page.addInitScript(({ canvases, runs, prompts, projects, chats }) => {
    projects ??= [{ id: 'site', folder: 'C:\\Projects\\Website' }]
    const tabs = canvases.map(canvas => canvas.id)
    window.graphit = {
      connect: async () => ({
        projects, tabs, activeId: tabs[0],
        canvases: canvases.map(canvas => ({ projectId: projects[0].id, progress: [], activity: [], ...canvas })),
        live: { runs, prompts, steers: [], chats },
      }),
      save: async () => {},
      setTabs: async () => {},
      onPrompt: callback => { window.prompts = callback; return () => {} },
      onChatProgress: () => () => {},
      onProgress: callback => { window.progress = callback; return () => {} },
      onRunEnded: callback => { window.ended = callback; return () => {} },
    }
  }, { canvases, runs, prompts, projects, chats })
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  const nav = page.getByRole('navigation', { name: 'Projects' })
  const row = name => nav.getByRole('group', { name, exact: true })
  const inspector = page.getByRole('complementary', { name: 'Node' })
  return { page, nav, row, inspector }
}

test('waiting and running siblings select separate nodes and update while another canvas is active', async t => {
  const home = {
    id: 'home', lastInteractedAt: now,
    graph: {
      title: 'Landing page',
      nodes: [node('plan', 'Plan'), node('layout', 'Build layout', 414), node('copy', 'Write copy', 414, 256)],
      edges: [{ source: 'plan', target: 'layout' }, { source: 'plan', target: 'copy' }],
    },
    progress: [done('plan', 'Plan prepared'), { nodeId: 'layout', status: 'running' }, { nodeId: 'copy', status: 'running' }],
  }
  // Node IDs are local to their canvas.
  const search = {
    id: 'search', graph: { title: 'Search', nodes: [node('layout', 'Index files')], edges: [] },
    progress: [{ nodeId: 'layout', status: 'running' }],
  }
  const runs = [home, search].map(({ id }) => ({ canvasId: id, dispatchId: id, stopping: false }))
  const { page, row, inspector } = await sidebar(t, [home, search], runs, [{
    id: 1, canvasId: home.id, nodeId: 'layout', attemptId: 'first',
    prompt: { title: 'Choose layout', actions: [{ id: 'allow', label: 'Allow' }] },
  }])
  const landing = row('Landing page')
  const other = row('Search')
  await landing.getByText('1/3', { exact: true }).waitFor()
  await landing.getByRole('button', { name: 'Landing page', description: /Waiting for input.*\bnow\b/ }).waitFor()
  assert.match(await other.innerText(), /Index files\s+running/)
  assert.doesNotMatch(await other.innerText(), /needs input/)
  await button(landing, 'Build layout needs input').click()
  await inspector.getByRole('form', { name: 'Choose layout' }).waitFor()
  await button(landing, 'Write copy running').click()
  assert.equal(await inspector.getByLabel('Instructions').inputValue(), 'Write copy')
  await page.evaluate(() => window.prompts([]))
  await button(landing, 'Build layout running').waitFor()
  assert.ok(await button(landing, 'Write copy running').isVisible())

  await button(other, 'Search').click()
  await page.evaluate(() => window.progress({ nodeId: 'copy', status: 'completed', output: 'Copy saved' }, 'home'))
  await landing.getByText('2/3', { exact: true }).waitFor()
  assert.doesNotMatch(await landing.innerText(), /Write copy|needs input/)
  await page.evaluate(() => {
    window.progress({ nodeId: 'layout', status: 'completed', output: 'Layout exported' }, 'home')
    window.ended('home', 'home')
  })
  await landing.getByText('3/3', { exact: true }).waitFor()
  await landing.getByText('Layout exported').waitFor()
  assert.doesNotMatch(await landing.innerText(), /running|Copy saved/)
  assert.ok(await button(other, 'Index files running').isVisible())
  await button(landing, 'Landing page').click()
  await landing.getByText('Layout exported').click()
  assert.equal(await inspector.getByLabel('Instructions').inputValue(), 'Build layout')
})

test('entries count all canvas tasks while keeping the next task, interaction time and review local to each canvas', async t => {
  const { page, row, inspector } = await sidebar(t, [{
    id: 'keys', lastInteractedAt: now - 8 * 60_000,
    graph: {
      title: 'Shortcuts',
      nodes: [
        node('draft', 'Draft'), node('test', 'Test shortcuts', 414), node('unused', 'Unconnected', 0, 256),
        { ...node('skip', 'Omitted', 414, 256), rejected: true },
        { ...node('file', 'Attachment', 414, 512), additionOf: 'draft' },
      ],
      edges: ['test', 'skip', 'file'].map(target => ({ source: 'draft', target })),
    },
    groups: [{ id: 'extras', ids: ['unused', 'skip'], collapsed: true }],
    progress: [done('draft', 'Drafted shortcuts'), done('unused', 'Unrelated result'), done('file', 'Attached')],
  }, {
    id: 'welcome', lastInteractedAt: now - 2 * 60 * 60_000, graph: {
      title: 'Onboarding',
      nodes: [
        { ...node('plan', 'Plan onboarding'), rejected: true },
        { ...node('test', 'Draft welcome flow', 414), pending: true },
      ],
      edges: [{ source: 'plan', target: 'test' }],
    },
  }, {
    id: 'empty', graph: { title: 'Scratch', nodes: [], edges: [] },
  }])
  const keys = row('Shortcuts')
  await button(page, 'Expand group').waitFor()
  await keys.getByText('2/4', { exact: true }).waitFor()
  await keys.getByText('8m', { exact: true }).waitFor()
  assert.doesNotMatch(await keys.innerText(), /Pending|Unrelated result|Drafted shortcuts/)
  await row('Onboarding').getByText('Pending', { exact: true }).waitFor()
  await row('Onboarding').getByRole('button', { name: 'Onboarding', description: /Pending.*\b2 hours ago\b/ }).waitFor()
  await row('Onboarding').getByText('Draft welcome flow').waitFor()
  assert.equal((await row('Scratch').innerText()).trim(), 'Scratch')
  await keys.getByText('Test shortcuts').click()
  assert.equal(await inspector.getByLabel('Instructions').inputValue(), 'Test shortcuts')
  await keys.getByText('now', { exact: true }).waitFor()
  await page.getByRole('tab', { name: 'Onboarding' }).click()
  await row('Onboarding').getByText('0/2', { exact: true }).waitFor()
  await keys.getByText('2/4', { exact: true }).waitFor()
  await button(page, 'Close Shortcuts').click()
  await button(keys, 'Shortcuts').click()
  await button(page, 'Expand group').waitFor()
  await keys.getByText('2/4', { exact: true }).waitFor()
})

test('the next task follows Start while the count tracks tasks added or deleted anywhere on the canvas', async t => {
  const { page, row, inspector } = await sidebar(t, [{
    id: 'release', graph: {
      title: 'Release notes', startId: 'draft',
      nodes: [node('draft', 'Draft notes'), node('review', 'Review notes', 414)],
      edges: [{ source: 'draft', target: 'review' }],
    },
  }])
  const entry = row('Release notes')
  await button(entry, 'Select Draft notes').waitFor()
  await entry.getByText('0/2', { exact: true }).waitFor()
  await button(page, 'Review notes').click()
  await button(inspector, 'Set as Start Node').click()
  await button(entry, 'Select Review notes').waitFor()
  await entry.getByText('0/2', { exact: true }).waitFor()
  await button(page, 'Add node').click()
  await entry.getByText('0/3', { exact: true }).waitFor()
  await button(inspector, 'Delete node').click()
  await entry.getByText('0/2', { exact: true }).waitFor()
  await button(entry, 'Select Review notes').click()
  assert.equal(await inspector.getByLabel('Instructions').inputValue(), 'Review notes')
})

test('Escape closes the compact sidebar immediately and reopening it allows task selection', async t => {
  const { page, nav, row, inspector } = await sidebar(t, [
    { id: 'draft', graph: { title: 'Draft', nodes: [node('review', 'Review draft')], edges: [] } },
    { id: 'notes', graph: { title: 'Notes', nodes: [node('review', 'Review notes')], edges: [] } },
  ])
  await page.getByRole('tab', { name: 'Notes' }).click()
  await page.setViewportSize({ width: 740, height: 900 })
  const show = button(page, 'Show sidebar')
  await show.click()
  await nav.waitFor()
  await page.keyboard.press('Escape')
  await nav.waitFor({ state: 'hidden' })
  assert.ok(await page.getByRole('tab', { name: 'Notes', selected: true }).isVisible())
  await show.click()
  await row('Notes').getByText('Review notes').click()
  await nav.waitFor({ state: 'hidden' })
  assert.equal(await inspector.getByLabel('Instructions').inputValue(), 'Review notes')
})

for (const [mode, width] of [['docked', 1280], ['overlay', 740]]) {
  test(`keyboard scrolling keeps the ${mode} sidebar controls in place with Completed expanded`, async t => {
    const canvases = Array.from({ length: 20 }, (_, i) => ({
      id: 'page-' + i, completed: i >= 10,
      graph: { title: 'Page ' + i, nodes: [node('review', 'Review page')], edges: [] },
    }))
    const { page, nav, row } = await sidebar(t, canvases, [], [], { viewport: { width, height: 480 } })
    if (mode === 'overlay') await button(page, 'Show sidebar').click()
    const list = nav.getByRole('region', { name: 'Projects and Completed' })
    const controls = ['Hide sidebar', 'New Project', 'Settings'].map(name => button(nav, name))
    const positions = () => Promise.all(controls.map(control => control.boundingBox()))
    await button(nav, 'New Project').focus()
    const before = await positions()
    await page.keyboard.press('Tab')
    assert.ok(await list.evaluate(el => el.matches(':focus-visible')))
    await page.keyboard.press('End')
    await page.waitForFunction(el => el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight,
      await list.elementHandle())
    await button(nav, 'Completed').click()
    const bounds = await list.boundingBox()
    for (const canvas of canvases.filter(canvas => canvas.completed)) {
      await page.keyboard.press('Tab')
      const entry = row(canvas.graph.title)
      assert.ok(await button(entry, canvas.graph.title).evaluate(el => el.matches(':focus-visible')))
      const box = await entry.boundingBox()
      assert.ok(box.y >= bounds.y && box.y + box.height <= bounds.y + bounds.height)
    }
    await page.keyboard.press('Tab')
    assert.ok(await button(nav, 'Settings').evaluate(el => el.matches(':focus-visible')))
    assert.deepEqual(await positions(), before)
  })
}

test('a full footer keeps chat launchers accessible, shows waiting chats and returns focus on minimize', async t => {
  const projects = Array.from({ length: 8 }, (_, i) => ({ id: 'site' + i, folder: 'C:\\Projects\\Site ' + i }))
  const chats = projects.map(({ id }) => ({ id: 'chat-' + id, projectId: id, turns: [] }))
  chats[6].turns.push({ status: 'waiting', text: 'Review', activity: [] })
  const prompts = [{ id: 1, chatId: chats[6].id, prompt: { title: 'Review', actions: [{ id: 'yes', label: 'Yes' }] } }]
  const { page, nav } = await sidebar(t, [], [], prompts, { projects, chats, viewport: { width: 1280, height: 480 } })
  const shortcuts = nav.getByRole('button', { name: /^Chat for / })
  const launcher = button(nav, 'Quick Chat for Site 7')
  const entry = button(nav, 'Chat for Site 7')
  await nav.getByRole('button', { name: 'Chat for Site 6', description: 'Waiting for input', exact: true }).waitFor()
  assert.equal(await nav.getByRole('button', { name: /^Quick Chat for / }).count(), chats.length)
  assert.ok(await shortcuts.count() < chats.length)
  const settings = await button(nav, 'Settings').boundingBox()
  await launcher.press('Enter')
  await button(page, 'Minimize chat').press('Enter')
  assert.ok(await entry.evaluate(el => el.matches(':focus-visible')))
  assert.deepEqual(await button(nav, 'Settings').boundingBox(), settings)
  await page.setViewportSize({ width: 1280, height: 1080 })
  await shortcuts.nth(chats.length - 1).waitFor()
  assert.equal(await shortcuts.count(), chats.length)
})
