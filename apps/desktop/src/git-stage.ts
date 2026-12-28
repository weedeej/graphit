import { readFileSync, writeFileSync } from 'node:fs'
import { withIndexLock, withTemporaryIndex, type GitWorkspace } from './git-changes'
import { parseChanges } from './git-evidence'
import { reviewedFile, type GitReviewState } from './git-review'
import type { GitReviewFile, GitStageAction } from './git-types'
import type { Activity } from './shared'

type Source = Awaited<ReturnType<typeof reviewedFile>>['source']
const stale = 'The file, index or review changed. Refresh Git changes and review the diff again.'
const unsupported = 'Cannot safely stage or unstage this change. Review it in Git.'

// Every selected block uses the coordinates of the original blob, so an
// earlier insertion or deletion outside the selection cannot move a hunk.
export function spliceHunks(diff: string, base: string, hunks: number[], reverse = false): string {
  const headers = diff.split('\n').flatMap((line, i) => line.startsWith('@@ ') ? [i] : [])
  const selected = new Set(hunks)
  const blocks = parseChanges(diff)
  if (!blocks.length || !hunks.length || selected.size !== hunks.length || hunks.some(h => !headers.includes(h)) ||
      diff.includes('\uFFFD') || base.includes('\uFFFD') || base.includes('\0')) throw new Error(unsupported)
  const lines = base.match(/[^\n]*\n|[^\n]+$/g) ?? []
  let header = 0, cursor = 0, text = ''
  for (const block of blocks) {
    while (headers[header + 1] < block.start) header++
    if (!selected.has(headers[header])) continue
    const start = reverse ? block.newStart : block.oldStart
    const before = reverse ? block.added : block.removed
    const after = reverse ? block.removed : block.added
    if (start > lines.length || before.some((line, i) => line !== lines[start + i])) throw new Error(stale)
    text += lines.slice(cursor, start).join('') + after.join('')
    cursor = start + before.length
  }
  return text + lines.slice(cursor).join('')
}

async function update(git: Source['git'], file: GitReviewFile, source: Source, action: GitStageAction) {
  const { path, head } = file
  const { index, change, work, staging, diff } = source
  const remove = (name: string) => git(['update-index', '--force-remove', '--', name])
  async function put(name: string, mode: string, id: string) {
    // Never --replace a conflicting file or directory in the index.
    try { await git(['update-index', '--add', '--cacheinfo', mode, id, name]) } catch {
      throw new Error('Cannot update the Git index. Check for a conflicting file or directory.')
    }
  }

  if (action.hunk !== undefined) {
    const [indexMode, oid] = index.split(' ', 2)
    const original = await git(['cat-file', 'blob', oid])
    const text = spliceHunks(diff, original, [action.hunk], action.kind === 'unstage')
    const blob = await git(['hash-object', '-w', '--stdin'], false, text)
    await put(path, indexMode, blob.trim())
  } else if (action.kind === 'stage') {
    if (change.status === 'Deleted') return remove(path)
    if (!work?.bytes || !staging?.mode) throw new Error(stale)
    // Git normalizes line endings for this path. Supply only the verified
    // bytes, never a path for Git to reopen after the review.
    const blob = await git(['hash-object', '-w', '--path=' + path, '--stdin'], false, work.bytes)
    if (change.originalPath) await remove(change.originalPath)
    await put(path, staging.mode, blob.trim())
  } else {
    if (change.status === 'Added') return remove(path)
    if (!head) throw new Error(stale)
    const prior = change.originalPath ?? path
    const entry = await git(['ls-tree', '-z', head, '--', prior])
    const match = /^(100644|100755) blob ([a-f0-9]+)\t/.exec(entry)
    if (!match || entry !== match[0] + prior + '\0' || prior.includes('\uFFFD')) throw new Error(unsupported)
    if (change.originalPath) {
      if (await git(['ls-files', '-z', '--', prior])) throw new Error(unsupported)
      await remove(path)
    }
    await put(prior, match[1], match[2])
  }
}

export async function gitStage(folder: GitWorkspace, activity: Omit<Activity, 'nodeId'>[], file: GitReviewFile,
  previous: GitReviewState | undefined, action: GitStageAction, current?: () => boolean): Promise<void> {
  if (!action || !file || action.kind !== (file.group === 'staged' ? 'unstage' : 'stage') ||
      file.group === 'conflicted' || (action.hunk !== undefined && !Number.isSafeInteger(action.hunk))) {
    throw new Error(unsupported)
  }
  const { source, review } = await reviewedFile(folder, activity, file, previous)
  if (review.revision !== action.revision || (current && !current())) throw new Error(stale)
  if (!source.staging || (action.hunk !== undefined && !source.staging.hunks.includes(action.hunk))) {
    throw new Error(unsupported)
  }

  await withIndexLock(file.root, source.git, async ({ before, install }) => {
    const bytes = await withTemporaryIndex(file.root, async (git, path) => {
      if (before) writeFileSync(path, before, { flag: 'wx' })
      await update(git, file, source, action)
      return readFileSync(path)
    })
    // Recheck the server-side selection, including the branch and exact
    // file identity. Publish the prepared index with no intervening await.
    const latest = await reviewedFile(folder, activity, file, previous)
    if (latest.review.revision !== action.revision || (current && !current()) || !source.unchanged()) {
      throw new Error(stale)
    }
    install(bytes)
  })
}
