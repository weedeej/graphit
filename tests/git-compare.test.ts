// node_modules/.bin/esbuild tests/git-compare.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { gitChanges } from '../src/git-changes'
import { adoptGit, compareGit, type GitComparison } from '../src/git-compare'
import { createWorktree } from '../src/git-worktree'

const story = 'story [draft].txt'
const original = 'title\nintro\nfirst\nbridge\nsecond\nnotes\nlast\n'
const read = (root: string, path = story) => readFileSync(join(root, path), 'utf8')
const recheck = () => {}

function project(t: TestContext, crlf = false) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-compare-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'local checkout')
  mkdirSync(root)
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true, stdio: 'pipe',
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(base, 'empty-config') },
  })
  git('init', '-b', 'main')
  git('config', 'user.name', 'Graphit Test')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'core.autocrlf', String(crlf))
  writeFileSync(join(root, story), crlf ? original.replaceAll('\n', '\r\n') : original)
  writeFileSync(join(root, 'old.txt'), 'obsolete')
  git('add', '-A')
  git('commit', '-m', 'Shared result')
  async function fork(id: string) {
    const [repo] = await gitChanges(root, [])
    const { folder, checkout } = await createWorktree(join(base, 'worktrees'), repo, repo.head!, id)
    const origin = { canvasId: 'canvas', nodeId: 'source' }
    return { id, folder, experiment: { checkout, origin, projectId: 'local' } }
  }
  return { root, git, fork }
}

type Result = GitComparison['alternatives'][number]
const all = (result: Result) => result.files.flatMap(file => file.changes.map(change => change.id))

function pick(result: Result, text: string) {
  const file = result.files.find(file => file.path === story)
  assert.ok(file, result.conflict)
  const line = file.diff.split(/\r?\n/).indexOf('+' + text)
  const change = file.changes.find(change => change.start <= line && line < change.end)
  assert.ok(change, file.conflict ?? 'Missing change for ' + text)
  return change.id
}

test('combine selected edits from different starting revisions around staged and unstaged changes', async t => {
  const { root, git, fork } = project(t)
  const left = await fork('left')
  const shifted = 'preface\n' + original
  writeFileSync(join(root, story), shifted)
  git('commit', '-am', 'Insert a preface before the next experiment')
  const right = await fork('right')
  const alternatives = [left, right]
  const first = original.replace('first', 'left edit\nextra line').replace('last', 'left ending')
  const second = shifted.replace('first', 'right opener').replace('last', 'right edit')
  writeFileSync(join(left.folder, story), first)
  git('-C', left.folder, 'commit', '-am', 'Left')
  writeFileSync(join(right.folder, story), second)
  writeFileSync(join(right.folder, 'unselected.txt'), 'omit me')
  const staged = shifted.replace('title', 'staged title')
  const local = staged.replace('second', 'local detail')
  writeFileSync(join(root, story), staged)
  git('add', '-u')
  writeFileSync(join(root, story), local)
  const index = git('ls-files', '--stage')
  const heads = git('show-ref', '--heads')

  const comparison = await compareGit(alternatives)
  const [a, b] = comparison.alternatives
  assert.deepEqual([a.branch, b.branch], ['left', 'right'])
  const ids = [pick(a, 'left edit'), pick(b, 'right edit')]
  const request = { revision: comparison.revision, ids }
  const preview = await adoptGit(alternatives, request, recheck)
  assert.deepEqual(preview.conflicts, [])
  assert.ok(preview.token)
  assert.match(preview.diff, /^\+left edit$/m)
  assert.match(preview.diff, /^\+extra line$/m)
  assert.match(preview.diff, /^\+right edit$/m)
  assert.doesNotMatch(preview.diff, /left ending|right opener|omit me|^\+(preface|staged title|local detail)/m)
  assert.equal(read(root), local)
  const applied = await adoptGit(alternatives, { ...request, apply: preview.token }, recheck)
  assert.equal(applied.applied, true)
  assert.equal(existsSync(join(root, '.git', 'index.lock')), false)
  assert.equal(read(root), local.replace('first', 'left edit\nextra line').replace('last', 'right edit'))
  assert.equal(existsSync(join(root, 'unselected.txt')), false)
  assert.equal(git('ls-files', '--stage'), index)
  assert.equal(git('show-ref', '--heads'), heads)
  assert.equal(read(left.folder), first)
  assert.equal(read(right.folder), second)
})

test('cancel a review without writing, including when the result is withdrawn before apply', async t => {
  const { root, git, fork } = project(t)
  const alternatives = [await fork('draft')]
  const [{ folder }] = alternatives
  writeFileSync(join(folder, story), original.replace('title', 'new title'))
  mkdirSync(join(folder, 'additions'))
  writeFileSync(join(folder, 'additions', 'new.txt'), 'new text')
  unlinkSync(join(folder, 'old.txt'))
  writeFileSync(join(root, 'mine.txt'), 'staged')
  git('add', 'mine.txt')
  writeFileSync(join(root, 'mine.txt'), 'unstaged')
  const state = () => [git('show-ref', '--heads'), git('ls-files', '--stage'), git('status', '--porcelain'),
    read(root), read(root, 'old.txt'), read(root, 'mine.txt'), existsSync(join(root, 'additions'))]
  const before = state()
  const comparison = await compareGit(alternatives)
  const request = { revision: comparison.revision, ids: all(comparison.alternatives[0]) }
  const preview = await adoptGit(alternatives, request, recheck)
  assert.match(preview.diff, /\+new text/)
  assert.ok(preview.token)
  assert.deepEqual(state(), before)
  await assert.rejects(adoptGit(alternatives, { ...request, apply: preview.token }, () => {
    throw new Error('Result withdrawn')
  }), /withdrawn/)
  assert.deepEqual(state(), before)
})

test('a whole result includes commits, staged and dirty edits, deletions and untracked binary files', async t => {
  const { root, git, fork } = project(t, true)
  const alternatives = [await fork('whole')]
  const [{ folder }] = alternatives
  const updated = read(folder).replace('title', 'new title')
  assert.match(updated, /\r\n/)
  writeFileSync(join(folder, story), updated)
  git('-C', folder, 'commit', '-am', 'Update the title')
  writeFileSync(join(folder, 'draft.txt'), 'staged\r\n')
  git('-C', folder, 'add', 'draft.txt')
  writeFileSync(join(folder, 'draft.txt'), 'staged\r\nworking')
  unlinkSync(join(folder, 'old.txt'))
  const bytes = Buffer.from([0, 1, 255, 10, 0])
  mkdirSync(join(folder, 'assets'))
  writeFileSync(join(folder, 'assets', 'image.bin'), bytes)

  const comparison = await compareGit(alternatives)
  const [result] = comparison.alternatives
  assert.deepEqual(result.files.map(file => file.path).sort(), ['assets/image.bin', 'draft.txt', 'old.txt', story])
  const request = { revision: comparison.revision, ids: all(result) }
  const preview = await adoptGit(alternatives, request, recheck)
  assert.deepEqual(preview.conflicts, [])
  assert.ok(preview.token)
  assert.match(preview.diff, /\+new title/)
  assert.match(preview.diff, /\+working/)
  assert.match(preview.diff, /-obsolete/)
  assert.match(preview.diff, /image\.bin/)
  await adoptGit(alternatives, { ...request, apply: preview.token }, recheck)
  assert.equal(read(root), updated)
  assert.equal(read(root, 'draft.txt'), 'staged\r\nworking')
  assert.deepEqual(readFileSync(join(root, 'assets', 'image.bin')), bytes)
  assert.equal(existsSync(join(root, 'old.txt')), false)
  assert.equal(git('diff', '--cached'), '')
  assert.equal(git('-C', folder, 'show', ':draft.txt'), 'staged\n')
})

test('overlapping alternatives and local collisions block the entire selection', async t => {
  const { root, git, fork } = project(t)
  const alternatives = [await fork('left'), await fork('right')]
  const [left, right] = alternatives
  writeFileSync(join(left.folder, story), original.replace('title', 'left title'))
  writeFileSync(join(right.folder, story), original.replace('title', 'right title'))
  writeFileSync(join(left.folder, 'new.txt'), 'alternative')
  unlinkSync(join(left.folder, 'old.txt'))
  const comparison = await compareGit(alternatives)
  const both = { revision: comparison.revision, ids: comparison.alternatives.flatMap(all) }
  const clash = await adoptGit(alternatives, both, recheck)
  assert.ok(clash.conflicts.some(message => message.includes(story)))
  assert.equal(clash.token, undefined)
  assert.equal(git('status', '--porcelain'), '')

  const mine = original.replace('title', 'my title')
  writeFileSync(join(root, story), mine)
  writeFileSync(join(root, 'new.txt'), 'my draft')
  const current = await compareGit(alternatives)
  const request = { revision: current.revision, ids: all(current.alternatives[0]) }
  const local = await adoptGit(alternatives, request, recheck)
  assert.ok(local.conflicts.some(message => message.includes(story)))
  assert.ok(local.conflicts.some(message => message.includes('new.txt')))
  assert.equal(local.token, undefined)
  assert.equal(read(root), mine)
  assert.equal(read(root, 'new.txt'), 'my draft')
  assert.equal(read(root, 'old.txt'), 'obsolete')
})

test('a reviewed diff cannot authorize a different selection, changed checkout or edited result', async t => {
  const { root, git, fork } = project(t)
  const alternatives = [await fork('draft')]
  const [{ folder }] = alternatives
  const draft = original.replace('title', 'draft title')
  writeFileSync(join(folder, story), draft)
  writeFileSync(join(folder, 'new.txt'), 'alternative')
  const local = original.replace('last', 'mine')
  writeFileSync(join(root, story), local)
  const comparison = await compareGit(alternatives)
  const [result] = comparison.alternatives
  const request = { revision: comparison.revision, ids: all(result) }
  const preview = await adoptGit(alternatives, request, recheck)
  assert.ok(preview.token)
  const apply = { ...request, apply: preview.token }
  const stale = /changed|refresh|stale/i
  await assert.rejects(adoptGit(alternatives, { ...apply, ids: [pick(result, 'draft title')] }, recheck), stale)
  const newer = local.replace('mine', 'ours')
  writeFileSync(join(root, story), newer)
  await assert.rejects(adoptGit(alternatives, apply, recheck), stale)
  const current = await compareGit(alternatives)
  const fresh = { revision: current.revision, ids: all(current.alternatives[0]) }
  const next = await adoptGit(alternatives, fresh, recheck)
  assert.ok(next.token)
  writeFileSync(join(folder, 'new.txt'), 'edited result')
  await assert.rejects(adoptGit(alternatives, { ...fresh, apply: next.token }, recheck), stale)
  assert.equal(read(root), newer)
  assert.equal(existsSync(join(root, 'new.txt')), false)
  assert.equal(git('diff', '--cached'), '')
})

test('a switched alternative is unavailable without hiding the other result', async t => {
  const { root, git, fork } = project(t)
  const alternatives = [await fork('one'), await fork('two')]
  const [one, two] = alternatives
  git('-C', one.folder, 'switch', '-c', 'different')
  writeFileSync(join(one.folder, story), 'wrong branch')
  writeFileSync(join(two.folder, story), original.replace('title', 'right branch'))
  const { alternatives: [unavailable, available] } = await compareGit(alternatives)
  assert.ok(unavailable.conflict)
  assert.deepEqual(unavailable.files, [])
  assert.ok(pick(available, 'right branch'))
  assert.equal(read(root), original)
})

test('an insertion shared with a neighboring replacement is not duplicated during adoption', async t => {
  const { root, fork } = project(t)
  const alternatives = [await fork('insert'), await fork('replace')]
  const insertion = original.replace('title', 'title\nshared')
  const replacement = original.replace('title', 'new title\nshared')
  writeFileSync(join(alternatives[0].folder, story), insertion)
  writeFileSync(join(alternatives[1].folder, story), replacement)
  const comparison = await compareGit(alternatives)
  const { revision, alternatives: [left, right] } = comparison
  const both = [...all(left), ...all(right)]
  const conflict = async (ids: string[], local: string) => {
    writeFileSync(join(root, story), local)
    const preview = await adoptGit(alternatives, { revision, ids }, recheck)
    assert.ok(preview.conflicts.some(reason => reason.includes(story)))
    assert.equal(preview.token, undefined)
    assert.equal(read(root), local)
  }
  await conflict(both, original)
  await conflict(all(left), replacement)
  await conflict(all(right), insertion)

  writeFileSync(join(root, story), original.replace('title', 'local title'))
  const adjacent = await adoptGit(alternatives, { revision, ids: all(left) }, recheck)
  assert.ok(adjacent.token)
  assert.match(adjacent.diff, / local title\n\+shared\n/)
})

test('explicit CRLF edits and an insertion at EOF survive selection, but competing appends conflict', async t => {
  const { root, fork } = project(t)
  const alternatives = [await fork('left'), await fork('right')]
  const proposed = original.replace('title\n', 'title\r\n') + 'left ending'
  writeFileSync(join(alternatives[0].folder, story), proposed)
  writeFileSync(join(alternatives[1].folder, story), original + 'right ending')
  const { revision, alternatives: [left, right] } = await compareGit(alternatives)
  const append = pick(left, 'left ending')
  const both = await adoptGit(alternatives, { revision, ids: [append, pick(right, 'right ending')] }, recheck)
  assert.ok(both.conflicts.some(reason => reason.includes(story)))
  assert.equal(both.token, undefined)
  writeFileSync(join(root, story), original.replace('bridge', 'local bridge'))
  const request = { revision, ids: [pick(left, 'title'), append] }
  const preview = await adoptGit(alternatives, request, recheck)
  assert.ok(preview.token)
  await adoptGit(alternatives, { ...request, apply: preview.token }, recheck)
  assert.equal(read(root), proposed.replace('bridge', 'local bridge'))
})

test('an existing Git lock or a concurrent staging operation prevents the entire write', async t => {
  const { root, git, fork } = project(t)
  const alternatives = [await fork('draft')]
  writeFileSync(join(alternatives[0].folder, story), original + 'draft')
  const { revision, alternatives: [result] } = await compareGit(alternatives)
  const request = { revision, ids: all(result) }
  const preview = await adoptGit(alternatives, request, recheck)
  assert.ok(preview.token)
  const apply = { ...request, apply: preview.token }
  const lock = join(root, '.git', 'index.lock')
  writeFileSync(lock, 'another operation', { flag: 'wx' })
  await assert.rejects(adoptGit(alternatives, apply, recheck), /lock/i)
  assert.equal(readFileSync(lock, 'utf8'), 'another operation')
  assert.equal(read(root), original)
  unlinkSync(lock)
  await assert.rejects(adoptGit(alternatives, apply, () => {
    writeFileSync(join(root, 'mine.txt'), 'mine')
    git('add', 'mine.txt')
  }), /changed|refresh/i)
  assert.equal(git('show', ':mine.txt'), 'mine')
  assert.equal(read(root), original)
  assert.equal(existsSync(lock), false)
})
