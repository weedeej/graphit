// node_modules/.bin/esbuild tests/worktree-project.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { gitChanges } from '../src/git-changes'
import { createWorktree } from '../src/git-worktree'
import { LibraryStore } from '../src/library'
import type { ResultOrigin } from '../src/shared'
import { seedExample } from './example.mjs'
import { assertUnavailableCanvas } from './unavailable-canvas'

const instruction = 'Try a different layout.'
const evidence = { source: 'Map the workspace', quote: 'The layout is in layout.txt.' }
const layout = (folder: string) => readFileSync(join(folder, 'layout.txt'), 'utf8')

async function setup(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-worktree-project-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'original project')
  mkdirSync(root)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
    cwd, windowsHide: true, encoding: 'utf8', stdio: 'pipe',
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(base, 'empty-config') },
  }).trim()
  git(root, 'init', '-b', 'main')
  writeFileSync(join(root, 'layout.txt'), 'baseline')
  git(root, 'add', 'layout.txt')
  git(root, '-c', 'user.name=Graphit Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Initial')
  writeFileSync(join(root, 'layout.txt'), 'original staged edit')
  git(root, 'add', 'layout.txt')
  writeFileSync(join(root, 'layout.txt'), 'original local edit')
  const [repo] = await gitChanges(root, [])
  const profile = join(base, 'profile')
  seedExample(profile, root)
  const open = () => new LibraryStore(profile)
  const store = open()
  const source = store.canvas(store.data.activeId)
  const nodeId = source.graph.nodes[0].id
  store.begin(source.id, 'run')
  const resultRevisions = [{ root, head: repo.head! }]
  store.checkpoint(source.id, { nodeId, status: 'completed', output: evidence.quote, resultRevisions })
  store.interrupt(source.id)
  async function branch(name: string, origin: ResultOrigin = { canvasId: source.id, nodeId }) {
    const { folder, checkout } = await createWorktree(join(base, 'alternatives'), repo, repo.head!, name)
    return store.addExperiment(folder, { checkout, origin, projectId: source.projectId }, instruction, evidence)
  }
  return { base, root, profile, open, store, git, source, branch }
}

test('alternatives require review and retain independent projects, edits and run folders after Stop and reopen', async t => {
  const { root, open, git, source, branch } = await setup(t)
  const original = structuredClone(source)
  const first = await branch('try/columns')
  const second = await branch('try/rows', { chatId: 'chat', projectId: source.projectId, turn: 1 })
  assert.notEqual(first.project.id, source.projectId)
  assert.notEqual(first.project.id, second.project.id)
  const reopened = open()
  assert.deepEqual(reopened.data.tabs, [source.id, first.canvas.id, second.canvas.id])
  assert.equal(reopened.data.activeId, second.canvas.id)
  for (const { canvas, project } of [first, second]) {
    const { id } = canvas
    assert.deepEqual(reopened.project(project.id), project)
    assert.equal(reopened.workspace(id), project.folder)
    assert.equal(layout(project.folder), 'baseline')
    const draft = reopened.canvas(id)
    assert.equal(draft.projectId, project.id)
    assert.equal(draft.graph.title, project.experiment.checkout.branch)
    assert.equal(draft.graph.nodes.length, 1)
    const [task] = draft.graph.nodes
    assert.equal(task.pending, true)
    assert.equal(task.instruction, instruction)
    assert.deepEqual(task.resultEvidence, evidence)
    assert.throws(() => reopened.begin(id, 'run'), /Review/)
    reopened.reviewCanvas(id, 'accept')
    reopened.begin(id, 'run')
    assert.equal(draft.run?.folder, project.folder)
    reopened.checkpoint(id, { nodeId: task.id, status: 'running' })
    writeFileSync(join(project.folder, 'layout.txt'), draft.graph.title)
    reopened.stop(id)
  }
  reopened.setTabs([source.id], source.id)
  const restored = open()
  for (const { project, canvas } of [first, second]) {
    const { folder, experiment } = project
    assert.equal(restored.openProject(folder).canvas?.id, canvas.id)
    assert.equal(restored.canvas(canvas.id).run?.status, 'stopped')
    assert.equal(layout(restored.projectFolder(project.id)), experiment.checkout.branch)
    assert.equal(git(folder, 'branch', '--show-current'), experiment.checkout.branch)
  }
  assert.deepEqual(restored.canvas(source.id), original)
  assert.equal(git(root, 'branch', '--show-current'), 'main')
  assert.equal(git(root, 'show', ':layout.txt'), 'original staged edit')
  assert.equal(layout(restored.workspace(source.id)), 'original local edit')
})

test('a changed or missing checkout blocks the experiment without switching branches or blocking the library', async t => {
  const { base, root, open, store, git, source, branch } = await setup(t)
  const { project, canvas } = await branch('try/columns')
  const { folder, experiment } = project
  assert.throws(() => store.addExperiment(folder, experiment, instruction, evidence), /already/)
  store.reviewCanvas(canvas.id, 'accept')
  git(folder, 'switch', '-c', 'other')
  writeFileSync(join(folder, 'layout.txt'), 'other branch edit')
  const changed = open()
  assert.throws(() => changed.projectFolder(project.id), /worktree|branch/i)
  assert.throws(() => changed.begin(canvas.id, 'run'), /worktree|branch/i)
  assert.equal(changed.canvas(canvas.id).run, undefined)
  assert.equal(git(folder, 'branch', '--show-current'), 'other')
  assert.equal(layout(folder), 'other branch edit')
  git(root, 'worktree', 'move', folder, join(base, 'moved'))
  const missing = open()
  assert.equal(missing.data.activeId, canvas.id)
  assert.throws(() => missing.workspace(canvas.id), /unavailable/)
  assert.equal(missing.workspace(source.id), root)
  assert.equal(layout(root), 'original local edit')
})

test('saved results cannot use a moving Git reference in place of the recorded commit', async t => {
  const { root, store, source, profile } = await setup(t)
  store.begin(source.id, 'run')
  store.checkpoint(source.id, {
    nodeId: source.graph.nodes[0].id, status: 'completed', output: evidence.quote,
    resultRevisions: [{ root, head: 'HEAD' }],
  })
  assertUnavailableCanvas(profile, source.id)
})
