import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

// The isolated project doubles as the working directory for this stand-in app-server.
function appServer(reply) {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = 'chat'
  let turn = 0
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    if (method !== 'turn/start') return send({ id, result: {} })
    const turnId = String(++turn)
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    const item = { id: turnId, type: 'agentMessage', phase: 'final_answer', text: reply }
    send({ method: 'item/completed', params: { threadId, turnId, item } })
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  })
}

export async function openResultProject(t, { output, activity = [], reply = 'Ready.' }) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-results-')))
  let app
  t.after(async () => {
    await app?.close()
    rmSync(profile, { recursive: true, force: true, maxRetries: 10 })
  })
  const project = { id: 'site', folder: join(profile, 'Website') }
  mkdirSync(join(project.folder, 'src'), { recursive: true })
  writeFileSync(join(project.folder, 'src', 'review.ts'), '// Preview\nexport const footer = false\n')
  writeFileSync(join(project.folder, 'app-server'), '(' + appServer.toString() + ')(' + JSON.stringify(reply) + ')')
  const id = 'report'
  const folder = join(profile, 'canvases', id)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(profile, 'library.json'), JSON.stringify({
    projects: [project], canvases: [id], tabs: [id], activeId: id,
  }))
  const node = { id: 'review', title: 'Inspect pages', instruction: 'Check the pages.', x: 0, y: 0 }
  const path = join(folder, 'canvas.json')
  writeFileSync(path, JSON.stringify({
    id, projectId: project.id, graph: { title: 'Report', nodes: [node], edges: [] },
    progress: [{ nodeId: node.id, status: 'completed', output }], activity,
  }))
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  const entry = env.GRAPHIT_TEST_DIST ? resolve(env.GRAPHIT_TEST_DIST, 'main.cjs') : '.'
  app = await _electron.launch({
    cwd: fileURLToPath(new URL('..', import.meta.url)), args: [entry, '--user-data-dir=' + profile], env,
  })
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  const page = await app.firstWindow()
  await page.getByRole('tab', { name: 'Report', selected: true }).waitFor()
  const inspector = page.getByRole('complementary', { name: 'Node' })
  const saved = () => JSON.parse(readFileSync(path, 'utf8'))
  const canvases = () => page.evaluate(async () => (await window.graphit.load()).canvases)
  return { app, page, inspector, saved, canvases, folder: project.folder }
}

export const button = (panel, name) => panel.getByRole('button', { name, exact: true })
export const field = (panel, name) => panel.getByRole('textbox', { name, exact: true })
export const result = panel => panel.getByRole('group', { name: 'Result', exact: true })

export async function annotate(panel, note) {
  await panel.getByRole('strong').last().selectText()
  await button(panel, 'Annotate passage').click()
  await field(panel, 'Annotation').fill(note)
  await button(panel, 'Save annotation').click()
  await panel.getByText(note, { exact: true }).waitFor()
}
