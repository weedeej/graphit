// node_modules/.bin/esbuild tests/git-evidence.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import test from 'node:test'
import { activityFeed, chatFeed } from '../src/codex-activity'
import { changeEvidence, matchedChanges, parseChanges, type GitEvidence } from '../src/git-evidence'
import type { Activity } from '../src/shared'

const cwd = process.cwd()
const path = join(cwd, 'note.txt')
const header = 'diff --git a/note.txt b/note.txt\nindex aabbccd..ddeeff0 100644\n--- a/note.txt\n+++ b/note.txt\n'
const noNewline = '\\ No newline at end of file\n'
const item = (diff: string, type = 'update') => ({
  id: 'patch', type: 'fileChange', status: 'completed', changes: [{ path: 'note.txt', kind: { type }, diff }],
})

function completed(diff: string, type?: string) {
  const evidence: GitEvidence[] = []
  activityFeed(event => evidence.push(...(event.gitEvidence ?? [])))('item/completed', { item: item(diff, type) }, { cwd })
  return evidence
}

for (const mode of ['node', 'Chat']) {
  test(mode + ' isolates completed worker changes, keeps summaries private and recognizes only the matching edits', () => {
    const entries: Omit<Activity, 'nodeId'>[] = []
    const notify = mode === 'node' ? activityFeed(entry => entries.push(entry))
      : chatFeed(entry => { if (entry.kind === 'tool') entries.push(entry) })
    const worker = { cwd: join(cwd, 'worker'), workerTurn: 'worker' }
    const patch = item('@@ -3 +3,2 @@\n-old\r\n+private\r\n+extra\r\n@@ -7 +8 @@\n-before\r\n+after\r\n')
    notify('item/completed', { item: item('@@ -1 +1 @@\n-root\n+edit\n') }, { cwd })
    notify('turn/completed', { turn: { items: [patch] } }, worker)
    assert.equal(entries.length, 2)
    assert.notEqual(entries[0].id, entries[1].id)
    assert.doesNotMatch(JSON.stringify(entries), /private|extra|before|@@/)
    const blocks = parseChanges(header + '@@ -1,6 +1,8 @@ section\n+mine\n heading\n-old\n+private\n+extra\n body\n' +
      '-user\n+other\n tail\n-before\n+after\n')
    assert.equal(blocks.length, 4)
    const proofs = entries[1].gitEvidence!
    assert.deepEqual(matchedChanges(path, blocks, proofs), [])
    const matches = matchedChanges(join(worker.cwd, 'note.txt'), blocks, proofs)
    assert.equal(matches.length, 2)
    assert.equal(matches[0], blocks[1])
    assert.equal(matches[1], blocks[3])
  })
}

test('only the exact postimage position, deletion and replacement qualify, including the final newline', () => {
  const evidence = completed('@@ -3 +3 @@\n-old\n+new\n')
  const duplicates = parseChanges('@@ -1,3 +1,3 @@\n-old\n+new\n context\n-old\n+new\n')
  assert.equal(duplicates.length, 2)
  assert.deepEqual(matchedChanges(path, duplicates, evidence), [duplicates[1]])
  for (const diff of [
    '@@ -2 +2 @@\n-old\n+new\n', '@@ -3 +3 @@\n-user\n+new\n', '@@ -3 +3 @@\n-old\n+user\n',
    '@@ -3 +3 @@\n-old\n+new\n' + noNewline, '@@ -3 +3,2 @@\n-old\n+new\n+user\n',
  ]) {
    const blocks = parseChanges(diff)
    assert.equal(blocks.length, 1)
    assert.deepEqual(matchedChanges(path, blocks, evidence), [])
  }
})

test('unified ranges yield exact file and diff offsets for insertion, deletion and unterminated lines', () => {
  const diff = '@@ -0,0 +1 @@\n+first\r\n@@ -3 +3,0 @@\n-old\r\n@@ -6 +6 @@\n-end\n' + noNewline + '+last\n' + noNewline
  const blocks = parseChanges(diff)
  assert.deepEqual(blocks, [
    { start: 1, end: 2, oldStart: 0, newStart: 0, removed: [], added: ['first\r\n'] },
    { start: 3, end: 4, oldStart: 2, newStart: 3, removed: ['old\r\n'], added: [] },
    { start: 5, end: 9, oldStart: 5, newStart: 5, removed: ['end'], added: ['last'] },
  ])
  assert.deepEqual(matchedChanges(path, blocks, completed(header + diff)), blocks)
  const crlf = ('@@ -6 +6 @@\n-end\n' + noNewline + '+last\n' + noNewline).replaceAll('\n', '\r\n')
  assert.deepEqual(matchedChanges(path, blocks, completed(crlf)), [blocks[2]])
})

for (const kind of ['add', 'delete'] as const) {
  test(kind + ' requires proof of the entire file and distinguishes creating/removing a file from changing its lines', () => {
    const text = 'private\r\nend'
    const evidence = completed(text, kind)
    const diff = (kind === 'add' ? '@@ -0,0 +1,2 @@\n+private\n+end\n' : '@@ -1,2 +0,0 @@\n-private\n-end\n') + noNewline
    const blocks = parseChanges(diff)
    assert.equal(blocks.length, 1)
    assert.doesNotMatch(JSON.stringify(evidence), /private/)
    assert.equal(evidence[0].rawDigest, createHash('sha256').update(text).digest('hex'))
    assert.deepEqual(matchedChanges(path, blocks, evidence, kind), blocks)
    assert.deepEqual(matchedChanges(path, blocks, evidence), [])
    assert.deepEqual(matchedChanges(path, blocks, completed(diff), kind), [])
    assert.deepEqual(matchedChanges(path, blocks, completed(text + '\n', kind), kind), [])
    assert.deepEqual(matchedChanges(path, blocks, changeEvidence(path, blocks, kind), kind), blocks)
  })
}

test('proposals, failed edits, unknown paths, moves and malformed patches grant no review authority', () => {
  const patch = item('@@ -1 +1 @@\n-old\n+private\n')
  const events: Omit<Activity, 'nodeId'>[] = []
  const notify = activityFeed(event => events.push(event))
  notify('item/started', { item: patch }, { cwd })
  notify('item/fileChange/patchUpdated', { itemId: patch.id, changes: patch.changes }, { cwd })
  notify('item/completed', { item: { ...patch, status: 'failed' } }, { cwd })
  notify('item/completed', { item: patch }, { workerTurn: 'unknown' })
  notify('item/completed', { item: { ...patch, changes: [
    { ...patch.changes[0], kind: { type: 'update', move_path: 'new.txt' } },
  ] } }, { cwd })
  assert.ok(events.every(event => !event.gitEvidence))
  assert.doesNotMatch(JSON.stringify(events), /private/)
  for (const invalid of [
    '', 'private text', '@@ -0 +1 @@\n-old\n+new\n', '@@ -1,2 +1 @@\n-old\n+new\n',
    '@@ -1 +1 @@\n-old\n+new\n@@ -1 +1 @@\n-old\n+new\n', '@@ -1 +1 @@\n-old\n+new\n+surplus\n',
    '@@ -1 +1 @@\n-old\n+new\n' + noNewline + '@@ -3 +3 @@\n-old\n+new\n',
    '@@ -1 +1 @@\n-old\n+new\n' + header + '@@ -2 +2 @@\n-old\n+new\n',
    '@@ -1 +0,0 @@\n-old\n@@ -2 +0,0 @@\n-old\n',
  ]) assert.deepEqual(completed(invalid), [])
})
