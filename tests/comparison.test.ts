// node_modules/.bin/esbuild tests/comparison.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { LiveChat } from '../src/background'
import { adoptExperiments, compareExperiments } from '../src/comparison'
import { gitChanges } from '../src/git-changes'
import { createWorktree } from '../src/git-worktree'
import { LibraryStore } from '../src/library'

function workspace(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-comparison-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'local')
  mkdirSync(root)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root, windowsHide: true, stdio: 'pipe',
    env: { ...env, GIT_CONFIG_GLOBAL: join(dir, 'config'), GIT_CONFIG_NOSYSTEM: '1' },
  })
  git('init', '-b', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.test')
  git('commit', '--allow-empty', '-m', 'Start')
  const store = new LibraryStore(join(dir, 'profile'), root)
  const source = store.data.projects[0].id
  async function branch(name: string, projectId = source, from = root) {
    const [repo] = await gitChanges(from, [])
    const { folder, checkout } = await createWorktree(join(dir, 'worktrees'), repo, repo.head!, name)
    const origin = { chatId: 'closed', turn: 1, projectId }
    return store.addExperiment(folder, { projectId, checkout, origin }, 'Try this design.', {
      source: 'Quick Chat · Turn 1', quote: 'Original result',
    })
  }
  return { store, root, git, source, branch }
}

test('comparison includes only sibling worktrees and their current node and temporary chat evidence', async t => {
  const { store, git, source, branch } = workspace(t)
  const left = await branch('wide')
  git('commit', '--allow-empty', '-m', 'New base')
  const right = await branch('narrow')
  await branch('other-project', left.project.id)
  await branch('other-checkout', source, left.project.folder)

  const canvas = store.reviewCanvas(left.canvas.id, 'accept')
  const nodeId = canvas.graph.nodes[0].id
  const output = 'See [preview](preview.html)'
  for (const attemptId of ['first', 'latest']) {
    store.begin(canvas.id, canvas.run ? { retry: nodeId } : 'run')
    store.activity(canvas.id, { nodeId, id: attemptId + ':test', kind: 'tool', text: 'Run npm test',
      status: attemptId === 'first' ? 'failed' : 'completed' })
    store.activity(canvas.id, { nodeId, id: attemptId + ':note', kind: 'commentary', text: 'Run all tests' })
    store.checkpoint(canvas.id, { nodeId, status: 'completed', output }, canvas.run!.dispatchId,
      { nodeId, status: 'completed', attemptId })
    store.interrupt(canvas.id)
  }
  const chats = new Map<string, { transcript: LiveChat }>()
  for (const projectId of [right.project.id, source]) {
    chats.set(projectId, { transcript: { projectId, id: projectId, manual: true, turns: [
      { text: 'Private draft', reply: 'Check failed', status: 'error',
        activity: [{ id: 'test', kind: 'tool', text: 'Run npm test', status: 'failed' }] },
      { text: 'Retry', reply: 'Provisional reply', status: 'waiting', activity: [] },
    ] } })
  }
  const comparison = await compareExperiments(store, chats, right.project.id)
  assert.deepEqual(comparison.alternatives.map(item => item.id), [left.project.id, right.project.id])
  assert.deepEqual(comparison.evidence, [
    { id: left.project.id, results: [
      { source: 'wide · wide', status: 'completed', output, checks: [{ text: 'Run npm test', status: 'completed' }] },
    ] },
    { id: right.project.id, results: [
      { source: 'Quick Chat · Turn 1', status: 'failed', output: 'Check failed',
        checks: [{ text: 'Run npm test', status: 'failed' }] },
      { source: 'Quick Chat · Turn 2', status: 'running', checks: [] },
    ] },
  ])
  chats.delete(right.project.id)
  const refreshed = await compareExperiments(store, chats, left.project.id)
  assert.deepEqual(refreshed.evidence.find(item => item.id === right.project.id)?.results, [])
})

test('only experiment IDs can select a checkout and changed membership prevents a reviewed write', async t => {
  const { store, root, source, branch } = workspace(t)
  await assert.rejects(compareExperiments(store, new Map(), source), /experiment/i)
  await assert.rejects(compareExperiments(store, new Map(), { root }), /experiment/i)
  const { project } = await branch('trial')
  writeFileSync(join(project.folder, 'page.txt'), 'New page')
  const { revision, alternatives } = await compareExperiments(store, new Map(), project.id)
  const ids = alternatives[0].files.flatMap(file => file.changes.map(change => change.id))
  const request = { revision, ids }
  const review = await adoptExperiments(store, project.id, request)
  assert.ok(review.token)
  const apply = { ...request, apply: review.token }
  for (const extra of [{ root }, { ids: [] }, { ids: ids.concat(ids) }, { ids: [null] }, { apply: true }]) {
    await assert.rejects(adoptExperiments(store, project.id, { ...apply, ...extra }), /invalid/i)
  }
  const pending = adoptExperiments(store, project.id, apply)
  store.data.projects = store.data.projects.filter(item => item.id !== project.id)
  await assert.rejects(pending, /project|experiment|changed/i)
  assert.equal(existsSync(join(root, 'page.txt')), false)
})
