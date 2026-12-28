// node_modules/.bin/esbuild tests/git-commit.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { gitCommit, gitCommitPreview } from '../src/git-commit'
import { gitReview } from '../src/git-review'
import { gitStage } from '../src/git-stage'
import type { GitCommitPick, GitCommitPreview, GitGroup, GitReview } from '../src/git-types'

const story = 'story [a].txt'
const other = 'story a.txt'
const original = 'intro\none\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\nending'

function repository(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-commit-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  const git = (...args: string[]) => execFileSync('git', ['--literal-pathspecs', ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true, stdio: 'pipe',
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'empty-config') },
  })
  const write = (path: string, text: string) => writeFileSync(join(root, path), text)
  const read = (path: string) => readFileSync(join(root, path), 'utf8')
  git('init', '-b', 'main')
  git('config', 'user.name', 'Graphit Test')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'core.autocrlf', 'false')
  write(story, original)
  write(other, 'other\n')
  git('add', '-A')
  git('commit', '-m', 'Original')
  const checkout = { root, branch: 'main', head: git('rev-parse', 'HEAD').trim() }
  async function open(path: string, group: GitGroup, head = checkout.head) {
    const file = { ...checkout, head, path, group }
    const { review } = await gitReview(root, [], file)
    const kind = group === 'staged' ? 'unstage' : 'stage'
    const apply = (hunk?: number, current?: () => boolean) =>
      gitStage(root, [], file, undefined, { kind, revision: review.revision, hunk }, current)
    return { review, apply }
  }
  const preview = (picks: GitCommitPick[] = []) => gitCommitPreview(root, [], { ...checkout, picks })
  return { root, git, read, write, checkout, open, preview }
}

function endingHunk(review: GitReview) {
  const lines = review.diff.split('\n')
  const headers = lines.flatMap((line, i) => line.startsWith('@@ ') ? [i] : [])
  assert.equal(headers.length, 2)
  assert.deepEqual(review.staging?.hunks, headers)
  assert.ok(lines.slice(headers[1]).includes('+new ending'))
  return headers[1]
}

test('staging and unstaging a shifted hunk keeps earlier edits in their original places', async t => {
  const { git, read, write, open } = repository(t)
  const staged = 'reserved\n' + original
  write(story, staged)
  write(other, 'reserved elsewhere\n')
  git('add', '-u')
  const before = git('ls-files', '--stage')
  const work = 'draft\n' + staged.replace('ending', 'new ending')
  write(story, work)
  write(other, 'other work\n')

  const unstaged = await open(story, 'unstaged')
  await unstaged.apply(endingHunk(unstaged.review))
  assert.equal(git('show', ':' + story), staged.replace('ending', 'new ending'))
  assert.equal(git('show', ':' + other), 'reserved elsewhere\n')
  assert.equal(read(story), work)

  const indexed = await open(story, 'staged')
  await indexed.apply(endingHunk(indexed.review))
  assert.equal(git('ls-files', '--stage'), before)
  assert.equal(read(story), work)
  assert.equal(read(other), 'other work\n')
})

test('whole-file staging and unstaging preserve a new file and a deletion in a missing folder', async t => {
  const { root, git, write, read, open } = repository(t)
  const removed = 'archive/note.txt'
  const added = 'new [a].txt'
  mkdirSync(join(root, 'archive'))
  write(removed, 'archived\n')
  git('add', '-A')
  git('commit', '-m', 'Archive')
  rmSync(join(root, 'archive'), { recursive: true })
  write(added, 'new text\n')
  write('new a.txt', 'unrelated\n')
  const head = git('rev-parse', 'HEAD').trim()
  for (const path of [added, removed]) {
    const work = await open(path, path === added ? 'untracked' : 'unstaged', head)
    assert.ok(work.review.staging)
    await work.apply()
    assert.equal(git('diff', '--cached', '-z', '--name-only'), path + '\0')
    const staged = await open(path, 'staged', head)
    assert.ok(staged.review.staging)
    await staged.apply()
    assert.equal(git('diff', '--cached'), '')
  }
  assert.equal(read(added), 'new text\n')
  assert.equal(existsSync(join(root, 'archive')), false)
})

test('cancelled, locked and outdated reviews leave the index and working copy intact', async t => {
  const { root, git, write, read, open } = repository(t)
  const before = git('ls-files', '--stage')
  write(story, 'first edit\n')
  const review = await open(story, 'unstaged')
  await assert.rejects(review.apply(undefined, () => false))
  assert.equal(git('ls-files', '--stage'), before)
  const lock = join(root, '.git/index.lock')
  writeFileSync(lock, 'busy', { flag: 'wx' })
  await assert.rejects(review.apply())
  assert.equal(read('.git/index.lock'), 'busy')
  rmSync(lock)
  write(story, 'later edit\n')
  await assert.rejects(review.apply())
  assert.equal(git('ls-files', '--stage'), before)
  assert.equal(read(story), 'later edit\n')
  const refreshed = await open(story, 'unstaged')
  await refreshed.apply()
  assert.equal(git('show', ':' + story), 'later edit\n')
})

test('a hard-linked working file cannot be staged from review', async t => {
  const { root, git, write, open } = repository(t)
  write(story, 'linked edit\n')
  linkSync(join(root, story), join(root, 'alias.txt'))
  const linked = await open(story, 'unstaged')
  assert.equal(linked.review.staging, undefined)
  await assert.rejects(linked.apply())
  assert.equal(git('diff', '--cached'), '')
})

function pick(preview: GitCommitPreview, path: string, hunk?: number): GitCommitPick {
  const file = preview.files.find(item => item.path === path)
  assert.ok(file)
  return { path, revision: file.revision, ...(hunk !== undefined && { hunks: [file.hunks[hunk].line] }) }
}

test('only the previewed file and hunk enter the local commit, leaving unrelated staged and unstaged work', async t => {
  const { root, git, write, read, checkout, preview } = repository(t)
  const tracking = 'refs/remotes/origin/main'
  git('update-ref', tracking, checkout.head)
  const added = 'notes.txt'
  const selected = original.replace('ending', 'new ending')
  const staged = 'reserved\n' + selected
  write(story, staged)
  write(other, 'staged elsewhere\n')
  write(added, 'commit notes\n')
  git('add', '-A')
  write(story, 'draft\n' + staged)
  write(other, 'other draft\n')
  const before = git('ls-files', '--stage')

  const available = await preview()
  assert.equal(available.diff, '')
  const picks = [pick(available, story, 1), pick(available, added)]
  const { revision, diff } = await preview(picks)
  assert.match(diff, /\+new ending/)
  assert.match(diff, /\+commit notes/)
  assert.doesNotMatch(diff, /reserved|elsewhere|draft/)
  assert.equal(git('rev-parse', 'HEAD').trim(), checkout.head)
  assert.equal(git('ls-files', '--stage'), before)

  write(added, 'edited after preview\n')
  const message = 'Revise ending\n\nInclude the notes.'
  const oid = await gitCommit(root, [], { ...checkout, picks }, { revision, message })
  assert.equal(git('rev-parse', 'refs/heads/main').trim(), oid)
  assert.equal(git('rev-parse', tracking).trim(), checkout.head)
  assert.equal(git('show', '-s', '--format=%B', 'HEAD').trimEnd(), message)
  assert.equal(git('diff', checkout.head, 'HEAD'), diff)
  assert.equal(git('show', 'HEAD:' + story), selected)
  assert.equal(git('show', 'HEAD:' + added), 'commit notes\n')
  assert.equal(git('show', 'HEAD:' + other), 'other\n')
  assert.equal(git('ls-files', '--stage'), before)
  assert.equal(read(story), 'draft\n' + staged)
  assert.equal(read(other), 'other draft\n')
  assert.equal(read(added), 'edited after preview\n')
})

test('replacing a folder with a file requires explicitly selecting the deletion inside it', async t => {
  const { root, git, write, checkout } = repository(t)
  mkdirSync(join(root, 'docs'))
  write('docs/note', 'original note\n')
  git('add', 'docs/note')
  git('commit', '-m', 'Add note')
  const base = { ...checkout, head: git('rev-parse', 'HEAD').trim() }
  git('rm', 'docs/note')
  write('docs', 'replacement file\n')
  git('add', 'docs')
  const staged = git('diff', '--cached')
  const available = await gitCommitPreview(root, [], { ...base, picks: [] })
  const added = pick(available, 'docs')
  await assert.rejects(gitCommitPreview(root, [], { ...base, picks: [added] }))
  assert.equal(git('rev-parse', 'HEAD').trim(), base.head)
  assert.equal(git('diff', '--cached'), staged)

  const request = { ...base, picks: [added, pick(available, 'docs/note')] }
  const { revision, diff } = await gitCommitPreview(root, [], request)
  assert.equal(diff, staged)
  await gitCommit(root, [], request, { revision, message: 'Replace docs folder' })
  assert.equal(git('diff', base.head, 'HEAD'), diff)
  assert.equal(git('show', 'HEAD:docs'), 'replacement file\n')
})

test('cancellation, a blank message, a different selection or a branch switch prevents the commit', async t => {
  const { root, git, write, checkout, preview } = repository(t)
  write(story, 'reviewed\n')
  write(other, 'different file\n')
  git('add', '-u')
  const index = git('ls-files', '--stage')
  const available = await preview()
  const request = { ...checkout, picks: [pick(available, story)] }
  const { revision } = await preview(request.picks)
  const action = { revision, message: 'Reviewed change' }
  await assert.rejects(gitCommit(root, [], request, action, () => false))
  await assert.rejects(gitCommit(root, [], request, { ...action, message: '  ' }))
  await assert.rejects(gitCommit(root, [], { ...checkout, picks: [pick(available, other)] }, action))
  git('switch', '-c', 'topic')
  await assert.rejects(gitCommit(root, [], request, action))
  assert.equal(git('rev-parse', 'HEAD').trim(), checkout.head)
  assert.equal(git('rev-parse', 'main').trim(), checkout.head)
  assert.equal(git('ls-files', '--stage'), index)
})

test('replacing the staged bytes invalidates both the unstage action and commit preview', async t => {
  const { root, git, write, read, open, checkout, preview } = repository(t)
  write(story, 'reviewed\n')
  git('add', '-u')
  const staged = await open(story, 'staged')
  const picks = [pick(await preview(), story)]
  const { revision } = await preview(picks)
  write(story, 'replacement\n')
  git('add', '-u')
  write(story, 'reviewed\n')
  await assert.rejects(staged.apply())
  await assert.rejects(gitCommit(root, [], { ...checkout, picks }, { revision, message: 'Stale' }))
  assert.equal(git('rev-parse', 'HEAD').trim(), checkout.head)
  assert.equal(git('show', ':' + story), 'replacement\n')
  assert.equal(read(story), 'reviewed\n')
})
