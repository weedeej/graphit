import { constants as buffer, isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdtempSync, openSync,
  readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { gitSelection, readGitFile, type GitWorkspace } from './git-changes'
import { diffLines } from './git-diff-lines'
import { changeEvidence, matchedChanges, parseChanges, type DiffBlock, type GitEvidence } from './git-evidence'
import type { GitChange, GitReview, GitReviewAction, GitReviewFile } from './git-types'
import type { Activity } from './shared'

export type GitReviewState = {
  snapshot: string
  accepted: string[]
  comments: GitReview['comments']
  proposals?: GitEvidence[]
}

type Event = Omit<Activity, 'nodeId'>
export type WorkingFile = { key: string; mode: number; bytes?: Buffer; missingParent?: boolean }

const stale = 'The file, index or review changed. Refresh Git changes and review the diff again.'
const unsafe = 'Review requires a regular file in this checkout. Check for links, missing folders or inaccessible files.'

function hash(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}

// Resolve neither links nor junctions on the way to the file. Keep the file
// identity and all bytes in the revision, including lines omitted by Git.
export function workingFile(root: string, path: string, allowMissingParent = false): WorkingFile {
  const parts = path.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part) ||
      (sep === '\\' && (/[\\:]/.test(part) || /[ .]$/.test(part))))) throw new Error(unsafe)
  let parent = root
  for (const part of parts.slice(0, -1)) {
    const child = join(parent, part)
    const entry = lstatSync(child, { throwIfNoEntry: false })
    if (!entry && allowMissingParent) {
      // Index-only operations can handle a deleted parent. Restoring a
      // file during review still requires the original parent to exist.
      if (relative(parent, realpathSync.native(parent))) throw new Error(unsafe)
      const directory = lstatSync(parent, { bigint: true })
      return { key: [parent, directory.dev, directory.ino].join('/'), mode: 0, missingParent: true }
    }
    if (!entry?.isDirectory()) throw new Error(unsafe)
    parent = child
  }
  if (relative(parent, realpathSync.native(parent))) throw new Error(unsafe)
  const file = join(root, path)
  const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!entry) {
    const directory = lstatSync(parent, { bigint: true })
    return { key: 'missing/' + directory.dev + '/' + directory.ino, mode: 0 }
  }
  if (!entry.isFile() || entry.nlink !== 1n) throw new Error(unsafe)
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd, { bigint: true })
    if (!stat.isFile() || stat.ino !== entry.ino || (entry.dev && entry.dev !== stat.dev) ||
        stat.nlink !== 1n || stat.size > buffer.MAX_STRING_LENGTH || relative(file, realpathSync.native(file))) {
      throw new Error(unsafe)
    }
    const bytes = readFileSync(fd)
    const key = [stat.dev, stat.ino, stat.mode, stat.mtimeNs, hash(bytes)].join('/')
    return { key, mode: Number(stat.mode) & 0o777, bytes }
  } finally {
    closeSync(fd)
  }
}

// Claim the reviewed file before replacing it, then check the claimed bytes.
// linkSync installs without replacing a file another editor created meanwhile.
// All temporary files live beside the target and never enter the Git index.
function replace(file: GitReviewFile, before: WorkingFile, next: string | undefined, mode: number) {
  const path = join(file.root, file.path)
  const temp = mkdtempSync(join(dirname(path), '.graphit-review-'))
  const original = join(temp, 'original')
  const replacement = join(temp, 'replacement')
  let claimed = false
  try {
    if (next !== undefined) {
      writeFileSync(replacement, next, { flag: 'wx', mode, flush: true })
      // Verify that this filesystem supports a no-clobber install before
      // moving an existing file out of the way.
      if (before.bytes) {
        const probe = join(temp, 'probe')
        linkSync(replacement, probe)
        unlinkSync(probe)
      }
      chmodSync(replacement, mode)
    }
    if (workingFile(file.root, file.path).key !== before.key) throw new Error(stale)
    if (before.bytes) {
      renameSync(path, original)
      claimed = true
      if (workingFile(temp, 'original').key !== before.key) throw new Error(stale)
    }
    if (next !== undefined) linkSync(replacement, path)
    if (claimed) unlinkSync(original)
  } catch (error) {
    if (claimed) {
      try {
        linkSync(original, path)
        unlinkSync(original)
      } catch {
        throw new Error('The file changed during review. The original was preserved at ' + original + '. Check both files.')
      }
    }
    if (error instanceof Error && error.message === stale) throw error
    throw new Error('Could not safely update the file. Check permissions and refresh Git changes.')
  } finally {
    try { unlinkSync(replacement) } catch { /* No replacement for a deletion. */ }
    try { rmdirSync(temp) } catch { /* Keep the original if restoration conflicted. */ }
  }
}

function completedEdits(activity: Event[]) {
  return activity.filter(event => event.kind === 'tool' && event.status === 'completed' && Array.isArray(event.editedPaths))
    .map(event => ({
      id: event.id,
      paths: event.editedPaths!.filter(path => typeof path === 'string' && isAbsolute(path) && !path.includes('\0')),
      evidence: Array.isArray(event.gitEvidence) ? event.gitEvidence : [],
    }))
}

// Read exact literal paths from the non-rename porcelain records. For a
// rename, both sides must be safe to change as a unit in the index.
function stagePlan(change: GitChange, work: WorkingFile | undefined, index: string, status: string,
  diff: string, text: boolean) {
  const { path, originalPath, group } = change
  if (!work || group === 'conflicted' || path.includes('\uFFFD') || originalPath?.includes('\uFFFD') ||
      !['Modified', 'Added', 'Deleted', 'Untracked', 'Renamed'].includes(change.status)) return
  const records = status.split('\0').filter(line => line.startsWith('1 '))
  function entry(name: string) {
    for (const line of records) {
      const fields = line.split(' ', 8)
      if (line.slice(fields.join(' ').length + 1) === name) return fields
    }
  }
  const regular = (mode?: string) => mode === '100644' || mode === '100755'
  const selected = entry(path)
  const mode = group === 'untracked' ? /^new file mode (\d+)$/m.exec(diff)?.[1] : selected?.[5]
  if (index && (!/^100(?:644|755) [a-f0-9]+ 0\t/.test(index) ||
      index.slice(index.indexOf('\t') + 1) !== path + '\0')) return
  if (originalPath) {
    const old = entry(originalPath)
    if (group === 'staged' ? old?.[1] !== 'D.' || !regular(old[3]) : old?.[1] !== '.D' || !regular(old[4])) return
  }
  if (group === 'staged') {
    if (change.status === 'Deleted' ? index || !regular(selected?.[3]) : !index) return
  } else if (change.status === 'Deleted' ? !index || work.bytes : !work.bytes || !regular(mode)) return
  const hunks = change.status === 'Modified' && text
    ? diff.split('\n').flatMap((line, i) => line.startsWith('@@ ') ? [i] : []) : []
  return { mode, hunks }
}

async function snapshot(folder: GitWorkspace, activity: Event[], file: GitReviewFile) {
  const { root, branch, head, group, path } = file
  const events = completedEdits(activity)
  const selection = await gitSelection(folder, events.flatMap(event => event.paths), { ...file, view: 'diff' }, true)
  const { repo, git, change } = selection
  if (branch !== repo.branch || head !== repo.head) throw new Error('The checkout changed. Refresh Git changes.')
  const absolute = join(root, path)
  const edits = events.filter(event => event.paths.includes(absolute))
  const evidence = edits.flatMap(event => event.evidence.filter(proof => proof?.path === absolute))
  const paths = change.originalPath ? [path, change.originalPath] : [path]
  let work: WorkingFile | undefined
  try { work = workingFile(root, path, true) } catch { /* Explain unsafe paths without following them. */ }

  const [diff, index, attrs] = await Promise.all([
    // Tracked diffs use Git's index and worktree handling, including a
    // symlink's target text or a deletion whose whole folder disappeared.
    work || group !== 'untracked' ? readGitFile(selection) : '',
    git(['ls-files', '--stage', '-z', '--', path]),
    git(['check-attr', '-z', 'filter', 'ident', 'working-tree-encoding', '--', ...paths]),
  ])
  // Sample again after Git has computed the diff. Porcelain v2 includes
  // branch, HEAD, file modes and the selected index object (including stages
  // for conflicts). Unrelated files cannot invalidate this selection.
  const status = await git(['status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind',
    '--untracked-files=all', '--no-renames', '--ignore-submodules=dirty', '--', ...paths])
  const key = hash(JSON.stringify([root, branch, head, change, status, index, attrs, work?.key,
    hash(diff), edits.map(event => event.id), evidence]))
  const blocks = parseChanges(diff)
  const transformed = attrs.split('\0').some((value, i) => i % 3 === 2 && value !== 'unset' && value !== 'unspecified')
  // Staging is an explicit Git operation. It doesn't require agent evidence
  // or an accepted review, and works in either direction on the index.
  const staging = transformed ? undefined : stagePlan(change, work, index, status, diff, !!blocks.length && !diff.includes('\uFFFD'))
  const kind: GitEvidence['kind'] = group === 'untracked' ? 'add' : change.status === 'Deleted' ? 'delete' : undefined
  const lines = work?.bytes?.toString('utf8').match(/[^\n]*\n|[^\n]+$/g) ?? []
  let conflict: string | undefined
  if (group === 'conflicted') conflict = 'Resolve the Git merge conflict before reviewing this file.'
  else if (group === 'staged') conflict = 'These changes are staged in Git. Review decisions apply only to working tree changes.'
  else if (!work || work.missingParent) conflict = unsafe
  else if (!change.reportedEdit || !evidence.length) conflict = 'No matching edit was recorded for this file. Other edits are protected.'
  else if (kind === 'add' ? !!index || !work.bytes : !/^100(?:644|755) [a-f0-9]+ 0\t/.test(index) ||
      (kind === 'delete') !== !work.bytes || (!kind && change.status !== 'Modified') || /^old mode /m.test(diff)) {
    conflict = 'The file type, permissions or Git status changed. Review these changes in Git.'
  } else if (transformed) {
    conflict = 'Git transforms this file on checkout. Review it in Git to protect its contents.'
  } else if (!blocks.length || diff.includes('\uFFFD') || (work.bytes && (!isUtf8(work.bytes) || work.bytes.includes(0)))) {
    conflict = 'Review decisions require a UTF-8 text diff. Binary and unsupported diffs are read-only.'
  } else if (blocks.some(block => block.newStart > lines.length ||
      block.added.some((line, i) => line !== lines[block.newStart + i]?.replace(/\r\n$/, '\n') && line !== lines[block.newStart + i]))) {
    conflict = 'The diff does not match the working file. Refresh Git changes before reviewing.'
  }
  const unchanged = () => workingFile(root, path, true).key === work?.key
  return { key, absolute, work, lines, blocks, evidence, index, diff, kind, conflict, staging, change, git, unchanged }
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>

function savedState(source: Snapshot, previous?: GitReviewState): GitReviewState {
  if (!previous || previous.snapshot !== source.key ||
      !Array.isArray(previous.accepted) || !previous.accepted.every(id => typeof id === 'string') ||
      !Array.isArray(previous.comments) || !previous.comments.every(c =>
        Number.isSafeInteger(c?.line) && c.line >= 0 && typeof c.text === 'string') ||
      (previous.proposals && (!Array.isArray(previous.proposals) || !previous.proposals.every(p =>
        p?.path === source.absolute && !p.kind && source.evidence.some(e => !e.kind && e.digest === p.digest))))) {
    return { snapshot: source.key, accepted: [], comments: [] }
  }
  return previous
}

function present(source: Snapshot, state: GitReviewState) {
  const { absolute, blocks, evidence, kind, diff, work } = source
  let conflict = source.conflict
  let restore: string | undefined
  const eligible = conflict ? [] : matchedChanges(absolute, blocks, state.proposals ?? evidence, kind)
  if (eligible.length && kind) {
    // A whole-file decision needs byte-exact proof, even when Git has
    // normalized line endings. Never remove an update to an untracked file.
    const original = eligible[0].removed.join('')
    const candidates = kind === 'add' ? [work!.bytes!.toString('utf8')] :
      [original, original.replace(/\r?\n/g, '\r\n'), original.replace(/\r\n/g, '\n')]
    restore = candidates.find(candidate => {
      const raw = hash(candidate)
      return evidence.some(e => e.kind === kind && e.rawDigest === raw)
    })
    if (restore === undefined) conflict = 'The complete file no longer matches the recorded edit. Other edits are protected.'
  }
  if (!conflict && !eligible.length) {
    conflict = 'The recorded edit no longer matches this diff. Overlapping or unrelated edits are protected.'
  }
  const choices = new Map<string, DiffBlock>()
  const changes: GitReview['changes'] = []
  if (!conflict) {
    const proofs = changeEvidence(absolute, eligible, kind)
    eligible.forEach((block, i) => {
      const id = hash(JSON.stringify([absolute, block.oldStart, proofs[i].digest]))
      choices.set(id, block)
      changes.push({ id, start: block.start, end: block.end, ...(state.accepted.includes(id) && { accepted: true }) })
    })
  }
  const review: GitReview = {
    revision: hash(JSON.stringify(state)), diff, changes, comments: state.comments, ...(conflict && { conflict }),
    ...(source.staging && { staging: { hunks: source.staging.hunks } }),
  }
  return { review, choices, restore }
}

// Splice only the selected ranges from the verified working text. Git can
// display LF for CRLF files. Keep bytes outside those ranges verbatim.
function revert({ lines, diff }: Snapshot, selected: DiffBlock[]) {
  const normalized = diffLines(diff).some(({ after, text }) =>
    after && lines[after - 1]?.endsWith('\r\n') && !text.endsWith('\r'))
  let text = '', cursor = 0
  for (const { newStart, added, removed } of selected) {
    text += lines.slice(cursor, newStart).join('')
    const adjacent = lines[newStart]?.endsWith('\n') ? lines[newStart] : lines[newStart - 1]
    const crlf = normalized && adjacent?.endsWith('\r\n')
    const original = removed.join('')
    text += crlf ? original.replace(/\r?\n/g, '\r\n') : original
    cursor = newStart + added.length
  }
  return text + lines.slice(cursor).join('')
}

function shift(position: number, selected: DiffBlock[]) {
  return selected.reduce((next, block) => position >= block.newStart + block.added.length
    ? next + block.removed.length - block.added.length : next, position)
}

// Use the unchanged index coordinates for context/removals and the adjusted
// working coordinates for additions. Require identical text at the new anchor.
function remapComments(comments: GitReview['comments'], from: string, to: string, selected: DiffBlock[]) {
  if (!comments.length) return []
  const before = diffLines(from), after = diffLines(to)
  return comments.flatMap(({ line, text }) => {
    const row = before[line]
    if (!row || selected.some(block => line >= block.start && line < block.end)) return []
    const adjusted = row.after && shift(row.after - 1, selected) + 1
    const index = after.findIndex(next => next.text === row.text && next.before === row.before && next.after === adjusted)
    return index === -1 ? [] : [{ line: index, text }]
  })
}

export async function reviewedFile(folder: GitWorkspace, activity: Event[], file: GitReviewFile, previous?: GitReviewState) {
  const source = await snapshot(folder, activity, file)
  const state = savedState(source, previous)
  return { source, state, ...present(source, state) }
}

export async function gitReview(folder: GitWorkspace, activity: Event[], file: GitReviewFile, previous?: GitReviewState,
  action?: GitReviewAction, current?: () => boolean, onReplaced?: () => void): Promise<{ review: GitReview; state?: GitReviewState }> {
  const opened = await reviewedFile(folder, activity, file, previous)
  const { source, review, choices, restore } = opened
  let { state } = opened
  if (!action) return { review }
  if (action.revision !== review.revision) throw new Error(stale)
  if (action.kind === 'comment') {
    const row = diffLines(review.diff)[action.line]
    if (!Number.isSafeInteger(action.line) || (!row?.before && !row?.after) ||
        typeof action.text !== 'string' || !action.text.trim()) {
      throw new Error('Choose a line in the current diff and enter a comment.')
    }
    state = { ...state, comments: [...state.comments, { line: action.line, text: action.text.trim() }] }
  } else {
    if (review.conflict) throw new Error(review.conflict)
    if ((action.kind !== 'accept' && action.kind !== 'reject') || !Array.isArray(action.ids) || !action.ids.length ||
        new Set(action.ids).size !== action.ids.length ||
        [...action.ids].some(id => !choices.has(id) || state.accepted.includes(id))) {
      throw new Error('Select pending changes in this diff. Other edits are protected.')
    }
    if (action.kind === 'accept') state = { ...state, accepted: [...state.accepted, ...action.ids] }
  }
  if ((current && !current()) || (source.work && !source.unchanged())) {
    throw new Error(stale)
  }
  if (action.kind !== 'reject') return { review: present(source, state).review, state }
  if (!source.work) throw new Error(unsafe)

  // Reconstruct from the trusted diff in file order, never renderer text or offsets.
  const selected: DiffBlock[] = [], remaining: DiffBlock[] = []
  for (const [id, block] of choices) (action.ids.includes(id) ? selected : remaining).push(block)
  const next = source.kind === 'add' ? undefined : source.kind === 'delete' ? restore : revert(source, selected)
  replace(file, source.work, next, source.work.mode || (source.index.startsWith('100755 ') ? 0o755 : 0o644))
  onReplaced?.()
  if (selected.length === source.blocks.length) {
    state = { snapshot: '', accepted: [], comments: [] }
    return { review: { revision: hash(JSON.stringify(state)), diff: '', changes: [], comments: [], clean: true }, state }
  }

  // Git may regroup the remaining lines into different hunks. Rebase only
  // previously proven edits, and only onto our own exact output.
  const refreshed = await snapshot(folder, activity, file).catch(() => undefined)
  if (!refreshed || refreshed.index !== source.index || refreshed.work?.bytes?.toString('utf8') !== next ||
      (current && !current())) {
    throw new Error('The rejection was applied, but the review changed again. Refresh Git changes.')
  }
  state = {
    snapshot: refreshed.key,
    accepted: state.accepted,
    comments: remapComments(state.comments, source.diff, refreshed.diff, selected),
    proposals: changeEvidence(source.absolute, remaining.map(block =>
      ({ ...block, newStart: shift(block.newStart, selected) }))),
  }
  return { review: present(refreshed, state).review, state }
}
