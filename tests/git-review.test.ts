// node_modules/.bin/esbuild tests/git-review.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { activityFeed } from '../src/codex-activity'
import { gitReview, type GitReviewState } from '../src/git-review'
import type { GitGroup, GitReview, GitReviewAction } from '../src/git-types'
import type { Activity } from '../src/shared'

function repository(t: TestContext, original: string | null = 'old\n') {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-review-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', windowsHide: true, stdio: 'pipe',
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'empty-config') },
  })
  git('init', '-b', 'main')
  git('config', 'user.name', 'Graphit Test')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'core.autocrlf', 'false')
  const path = 'story [draft].txt'
  const file = join(root, path)
  if (original !== null) writeFileSync(file, original)
  git('add', '-A')
  git('commit', '--allow-empty', '-m', 'Original')

  function report(diff?: string, type = 'update', group: GitGroup = 'unstaged') {
    const activity: Omit<Activity, 'nodeId'>[] = []
    const notify = activityFeed(event => activity.push(event))
    const changes = [{ path, kind: { type }, diff }]
    notify('item/completed', {
      item: { id: 'patch', type: 'fileChange', status: 'completed', changes },
    }, { cwd: root })
    const request = { root, path, group, branch: 'main', head: git('rev-parse', 'HEAD').trim() }
    return (state?: GitReviewState, action?: GitReviewAction) => gitReview(root, activity, request, state, action)
  }
  return { root, git, file, report }
}

function changeAt(review: GitReview, text: string) {
  const line = review.diff.split(/\r?\n/).indexOf(text)
  const change = review.changes.find(c => c.start <= line && line < c.end)
  assert.ok(change, review.conflict ?? 'Expected a reviewable change at ' + text)
  return { ...change, line }
}

test('individual choices in one hunk preserve other edits, staging and a comment on a shifted line', async t => {
  const original = 'title\nintro\nnotes\nsection\nold first\nbridge\nold second\nend\n'
  const { root, git, file, report } = repository(t, original)
  const other = join(root, 'other.txt')
  const staged = original.replace('title', 'staged title')
  writeFileSync(file, staged)
  writeFileSync(other, 'staged elsewhere\n')
  git('add', '-A')
  const index = git('ls-files', '--stage')
  const before = staged.replace('notes', 'local notes')
  const proposed = before.replace('old first', 'first\ndetail').replace('old second', 'second')
  writeFileSync(file, proposed)
  writeFileSync(other, 'working elsewhere\n')
  const open = report(`@@ -2,7 +2,8 @@
 intro
 local notes
 section
-old first
+first
+detail
 bridge
-old second
+second
 end
`)
  const { review } = await open()
  assert.match(review.diff, /\+local notes/)
  assert.equal(review.changes.length, 2)
  const second = changeAt(review, '+second')
  const text = 'Keep this wording'
  const commented = await open(undefined, { kind: 'comment', revision: review.revision, line: second.line, text })
  const accepted = await open(commented.state, {
    kind: 'accept', revision: commented.review.revision, ids: [changeAt(commented.review, '+second').id],
  })
  assert.equal(readFileSync(file, 'utf8'), proposed)
  assert.equal(git('ls-files', '--stage'), index)
  const rejected = await open(accepted.state, {
    kind: 'reject', revision: accepted.review.revision, ids: [changeAt(accepted.review, '+first').id],
  })
  assert.equal(readFileSync(file, 'utf8'), before.replace('old second', 'second'))
  assert.equal(readFileSync(other, 'utf8'), 'working elsewhere\n')
  assert.equal(git('ls-files', '--stage'), index)
  const { review: reopened } = await open(JSON.parse(JSON.stringify(rejected.state)))
  const remaining = changeAt(reopened, '+second')
  assert.equal(reopened.changes.length, 1)
  assert.equal(remaining.accepted, true)
  assert.deepEqual(reopened.comments, [{ line: remaining.line, text }])
})

const update = '@@ -1 +1 @@\n-old\n+new\n'

test('an edit made during review invalidates an otherwise unchanged checkout and status', async t => {
  const { file, git, report } = repository(t)
  writeFileSync(file, 'new\n')
  const open = report(update)
  const { review } = await open()
  const ids = [changeAt(review, '+new').id]
  const status = git('status', '--porcelain', '--branch')
  writeFileSync(file, 'mine\n')
  assert.equal(git('status', '--porcelain', '--branch'), status)
  for (const kind of ['accept', 'reject'] as const) {
    await assert.rejects(open(undefined, { kind, revision: review.revision, ids }), /refresh|changed|stale/i)
  }
  const { review: refreshed } = await open()
  assert.ok(refreshed.conflict)
  assert.deepEqual(refreshed.changes, [])
  assert.equal(readFileSync(file, 'utf8'), 'mine\n')
  assert.equal(git('diff', '--cached'), '')
})

test('a line ending change invalidates the review even when Git shows the same diff', async t => {
  const { file, git, report } = repository(t)
  git('config', 'core.autocrlf', 'true')
  writeFileSync(file, 'new\r\n')
  const open = report(update)
  const { review } = await open()
  const ids = [changeAt(review, '+new').id]
  const visible = git('diff')
  writeFileSync(file, 'new\n')
  assert.equal(git('diff'), visible)
  await assert.rejects(open(undefined, { kind: 'reject', revision: review.revision, ids }), /refresh|changed|stale/i)
  assert.equal(readFileSync(file, 'utf8'), 'new\n')
})

test('rejecting a deletion restores the original line ending beside an unrelated CRLF line', async t => {
  const original = 'old\nnext\r\n'
  const { file, git, report } = repository(t, original)
  writeFileSync(file, 'next\r\n')
  const open = report('@@ -1,2 +1 @@\n-old\n next\r\n')
  const { review } = await open()
  await open(undefined, { kind: 'reject', revision: review.revision, ids: [changeAt(review, '-old').id] })
  assert.equal(readFileSync(file, 'utf8'), original)
  assert.equal(git('status', '--porcelain'), '')
})

test('decisions cannot alter a staged-only change', async t => {
  const { file, git, report } = repository(t)
  writeFileSync(file, 'new\n')
  git('add', '-u')
  const index = git('ls-files', '--stage')
  const { review } = await report(update, 'update', 'staged')()
  assert.match(review.diff, /\+new/)
  assert.match(review.conflict ?? '', /stag|index|working/i)
  assert.deepEqual(review.changes, [])
  assert.equal(git('ls-files', '--stage'), index)
  assert.equal(readFileSync(file, 'utf8'), 'new\n')
})

test('a path alone cannot authorize a choice and mixed valid and unknown IDs cannot apply partially', async t => {
  const { file, report } = repository(t)
  writeFileSync(file, 'new\n')
  const open = report(update)
  const { review } = await open()
  const { id } = changeAt(review, '+new')
  await assert.rejects(open(undefined, { kind: 'reject', revision: review.revision, ids: [id, 'unknown'] }))
  const pathOnly = report()
  const { review: blocked } = await pathOnly()
  assert.ok(blocked.conflict)
  assert.deepEqual(blocked.changes, [])
  await assert.rejects(pathOnly(undefined, { kind: 'reject', revision: blocked.revision, ids: [id] }))
  assert.equal(readFileSync(file, 'utf8'), 'new\n')
})

test('a hard link created during review cannot redirect a rejection to another file', async t => {
  const { file, root, report } = repository(t)
  writeFileSync(file, 'new\n')
  const open = report(update)
  const { review } = await open()
  const alias = join(root, 'alias.txt')
  linkSync(file, alias)
  await assert.rejects(open(undefined, {
    kind: 'reject', revision: review.revision, ids: [changeAt(review, '+new').id],
  }))
  assert.equal(readFileSync(file, 'utf8'), 'new\n')
  assert.equal(readFileSync(alias, 'utf8'), 'new\n')
})

test('an unresolved merge explains why review choices are blocked', async t => {
  const { git, file, report } = repository(t)
  git('switch', '-c', 'topic')
  writeFileSync(file, 'new\n')
  git('commit', '-am', 'Topic')
  git('switch', 'main')
  writeFileSync(file, 'mine\n')
  git('commit', '-am', 'Main')
  assert.throws(() => git('merge', 'topic'))
  const work = readFileSync(file)
  const unmerged = git('ls-files', '-u')
  const { review } = await report(update, 'update', 'conflicted')()
  assert.match(review.conflict ?? '', /merge|conflict|resolve/i)
  assert.deepEqual(review.changes, [])
  assert.deepEqual(readFileSync(file), work)
  assert.equal(git('ls-files', '-u'), unmerged)
})

for (const type of ['add', 'delete'] as const) {
  const change = type === 'add' ? 'addition' : 'deletion'
  test('rejecting a file ' + change + ' restores the clean working tree without staging', async t => {
    const content = 'first\nlast without newline'
    const adding = type === 'add'
    const { git, file, report } = repository(t, adding ? null : content)
    if (adding) writeFileSync(file, content)
    else rmSync(file)
    const open = report(content, type, adding ? 'untracked' : 'unstaged')
    const { review } = await open()
    const ids = [changeAt(review, adding ? '+first' : '-first').id]
    const result = await open(undefined, { kind: 'reject', revision: review.revision, ids })
    assert.equal(result.review.clean, true)
    assert.equal(git('status', '--porcelain'), '')
    if (adding) assert.equal(existsSync(file), false)
    else assert.equal(readFileSync(file, 'utf8'), content)
  })
}
