// node_modules/.bin/esbuild tests/experiment.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { LiveChat } from '../src/background'
import { resultBranch } from '../src/experiment'
import { LibraryStore } from '../src/library'
import { seedExample } from './example.mjs'

const output = 'Try wider columns.'
const instruction = 'Widen the columns.'

function setup(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-experiment-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
    cwd, env: { ...env, GIT_CONFIG_GLOBAL: join(dir, 'config'), GIT_CONFIG_NOSYSTEM: '1' },
    windowsHide: true, encoding: 'utf8', stdio: 'pipe',
  }).trim()
  function repo(name: string) {
    const folder = join(dir, name)
    mkdirSync(folder)
    git(folder, 'init', '-b', 'main')
    return folder
  }
  const root = repo('site')
  git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'Start')
  const head = git(root, 'rev-parse', 'HEAD')
  const profile = join(dir, 'profile')
  seedExample(profile, root)
  const store = new LibraryStore(profile)
  const canvas = store.canvas(store.data.activeId)
  const parent = join(dir, 'worktrees')
  const chats = new Map<string, { transcript: LiveChat }>()
  const branch = (origin: unknown, reply = output) => resultBranch(store, chats, origin, reply)
  return { git, store, canvas, root, repo, head, parent, chats, branch }
}

test('a retry offers only its own edits and checks the exact result and HEAD again before creating anything', async t => {
  const { git, store, canvas, root, repo, head, parent, branch } = setup(t)
  const { id: canvasId } = canvas
  const nodeId = canvas.graph.nodes[0].id
  function run(attemptId: string, folder: string) {
    store.begin(canvasId, canvas.run ? { retry: nodeId } : 'run')
    store.activity(canvasId, { nodeId, id: attemptId + ':edit', kind: 'tool', status: 'completed',
      text: 'Edited file', editedPaths: [join(folder, 'file')] })
    store.checkpoint(canvasId, { nodeId, status: 'completed', output }, canvas.run!.dispatchId,
      { nodeId, status: 'completed', attemptId })
    store.interrupt(canvasId)
  }
  run('before', repo('old'))
  const linked = repo('linked')
  run('current', linked)
  const origin = { canvasId, nodeId, attemptId: 'current' }
  assert.throws(() => branch({ ...origin, attemptId: 'before' }), /changed/)
  assert.throws(() => branch({ canvasId, nodeId }), /changed/)
  assert.throws(() => branch({ ...origin, projectId: canvas.projectId }), /Invalid/)
  assert.throws(() => branch(origin, 'Forged'), /changed/)
  const choices = await branch(origin).bases()
  assert.deepEqual(choices.map(base => [base.repo.root, base.revision, base.recorded]), [
    [root, head, false], [linked, null, false],
  ])
  const [base] = choices
  const create = (selection: unknown) => branch(origin).create(parent, selection, 'try/wider', instruction)
  await assert.rejects(create({ ...base, revision: 'HEAD' }), /changed/)
  await assert.rejects(create({ ...base, repo: { ...base.repo, root: linked } }), /changed/)
  writeFileSync(join(root, 'draft'), 'New uncommitted change')
  await assert.rejects(create(base), /changed/)
  const [updated] = await branch(origin).bases()
  const pending = create(updated)
  store.begin(canvasId, { retry: nodeId })
  await assert.rejects(pending, /changed/)
  assert.equal(git(root, 'branch', '--list', 'try/wider'), '')
  assert.equal(existsSync(parent), false)
})

test('a branch uses one settled Quick Chat reply and excludes edits outside the new worktree on further branches', async t => {
  const { canvas, root, repo, head, parent, chats, branch } = setup(t)
  const { projectId } = canvas
  const chatId = 'chat'
  const other = repo('other')
  const activity = [{ id: 'edit', kind: 'tool' as const, status: 'completed' as const,
    text: 'Edited file', editedPaths: [join(other, 'file')] }]
  const transcript: LiveChat = {
    id: chatId, projectId, turns: [
      { text: 'Earlier', activity, reply: output, status: 'completed' },
      { text: 'Review', activity: [], reply: output, status: 'error', resultRevisions: [{ root, head }],
        usageAttempts: [{ nodeId: chatId, attemptId: 'review', status: 'failed' }] },
      { text: 'Later', activity: [], reply: output, status: 'waiting' },
    ],
  }
  chats.set(chatId, { transcript })
  const origin = { chatId, projectId, turn: 2, attemptId: 'review' }
  assert.throws(() => branch({ ...origin, turn: 0 }), /Invalid/)
  assert.throws(() => branch({ ...origin, turn: 1 }), /changed/)
  assert.throws(() => branch({ chatId, projectId, turn: 3 }), /changed/)
  assert.throws(() => branch({ ...origin, projectId: 'other' }), /changed/)
  const choices = await branch(origin).bases()
  assert.deepEqual(choices.map(base => [base.repo.root, base.recorded]), [[root, true]])
  const { canvas: draft, project } = await branch(origin).create(parent, choices[0], 'try/wider', instruction)
  assert.deepEqual(draft.graph.nodes[0].resultEvidence, { source: 'Quick Chat · Turn 2', quote: output, failed: true })
  assert.deepEqual(project.experiment.origin, origin)
  chats.delete(chatId)
  assert.throws(() => branch(origin), /changed/)
  chats.set('experiment', { transcript: { id: 'experiment', projectId: project.id,
    turns: [{ text: 'Compare', activity, reply: output, status: 'completed' }] } })
  const nested = await branch({ chatId: 'experiment', projectId: project.id, turn: 1 }).bases()
  assert.deepEqual(nested.map(base => base.repo.root), [project.folder])
})
