import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { checkouts, gitCommand, reader, withIndexLock, withTemporaryIndex, type GitWorkspace } from './git-changes'
import { parseChanges } from './git-evidence'
import { spliceHunks } from './git-stage'
import type { GitCommitAction, GitCommitPreview, GitCommitRequest } from './git-types'
import { commitId } from './git-worktree'

type Git = Awaited<ReturnType<typeof reader>>
const stale = 'The checkout, staged changes or selection changed. Refresh Git changes and review the commit again.'
const unsupported = 'Choose staged files with a complete Git diff. Check for links, submodules or unsupported text.'

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export function validCommitRequest(value: unknown): value is GitCommitRequest {
  const { root, branch, head, picks } = (value ?? {}) as GitCommitRequest
  if (typeof root !== 'string' || !isAbsolute(root) || (branch !== null && typeof branch !== 'string') ||
      (head !== null && (typeof head !== 'string' || !commitId.test(head))) || !Array.isArray(picks)) return false
  const paths = new Set<string>()
  for (const pick of picks) {
    if (!pick || typeof pick.path !== 'string' || !pick.path || paths.has(pick.path) ||
        typeof pick.revision !== 'string' || !pick.revision ||
        Object.keys(pick).some(key => !['path', 'revision', 'hunks'].includes(key))) return false
    paths.add(pick.path)
    const { hunks } = pick
    if (hunks !== undefined && (!Array.isArray(hunks) || !hunks.length ||
        new Set(hunks).size !== hunks.length || [...hunks].some(h => !Number.isSafeInteger(h) || h < 0))) return false
  }
  return true
}

export function validCommitAction(value: unknown): value is GitCommitAction {
  const { message, revision } = (value ?? {}) as GitCommitAction
  return typeof revision === 'string' && !!revision && typeof message === 'string' && !!message.trim() &&
    !message.includes('\0') && Buffer.from(message).toString() === message
}

async function checkout(folder: GitWorkspace, editedPaths: string[], request: GitCommitRequest) {
  if (!validCommitRequest(request)) throw new Error('Invalid Git commit selection.')
  if (!request.branch) throw new Error('Check out a local branch before committing.')
  if (!(await checkouts(folder, editedPaths)).has(request.root)) throw new Error('Git repository unavailable.')
  return reader(request.root, true)
}

// Require HEAD to point directly to a local branch, even when another ref
// resolves to the same commit. Also cover linked worktrees and unborn branches.
async function verifyCheckout(git: Git, { root, branch, head }: GitCommitRequest) {
  const ref = 'refs/heads/' + branch
  const [target, indirect, oid, directories] = await Promise.all([
    git(['symbolic-ref', '-q', '--no-recurse', 'HEAD'], true),
    git(['symbolic-ref', '-q', '--no-recurse', ref], true),
    git(['rev-parse', '-q', '--verify', 'HEAD'], true),
    git(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']),
  ])
  const [admin, common] = directories.split(/\r?\n/)
  if (target.trimEnd() !== ref || target.includes('\uFFFD') || indirect || (oid.trim() || null) !== head ||
      !isAbsolute(admin) || !isAbsolute(common)) throw new Error(stale)
  const operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'BISECT_START',
    'rebase-apply', 'rebase-merge', 'sequencer']
  if (operations.some(name => lstatSync(join(admin, name), { throwIfNoEntry: false }))) {
    throw new Error('Finish the current Git operation before committing.')
  }
  return JSON.stringify([root, branch, head, ...[root, join(root, '.git'), admin, common].map(path => {
    const { dev, ino, birthtimeNs } = lstatSync(path, { bigint: true })
    return [dev, ino, birthtimeNs].join(':')
  })])
}

// Git emits the NUL-delimited raw records first, then their corresponding
// patches. Read both together so every selection refers to the same objects.
async function staged(git: Git, base: string, identity: string) {
  const raw = await git(['diff', '--cached', '--raw', '-z', '--patch', '--binary', '--no-abbrev',
    '--no-ext-diff', '--no-textconv', '--no-color', '--find-renames', '--ita-invisible-in-index',
    '--ignore-submodules=none', '--submodule=short', base, '--'])
  const changes = new Map<string, {
    mode: string; old: string; oid: string; remove?: string; patch: string; file: GitCommitPreview['files'][number]
  }>()
  if (!raw) return changes
  const split = raw.indexOf('\0\0')
  if (split < 0) throw new Error(unsupported)
  const records = raw.slice(0, split).split('\0')
  const patches = raw.slice(split + 2).split(/(?<=\n)(?=diff --git )/)
  let next = 0
  for (let i = 0; i < records.length;) {
    const record = records[i++]
    const [before, mode, old, oid, status] = record.slice(1).split(' ')
    if (status === 'U') throw new Error('Resolve Git conflicts before committing.')
    const from = records[i++]
    const path = /^[RC]/.test(status) ? records[i++] : from
    const patch = patches[next++]
    if (status === 'T') next++ // A change of file type has separate delete and add patches.
    if (!patch?.startsWith('diff --git ') || !path || !commitId.test(old) || !commitId.test(oid)) throw new Error(unsupported)
    if (![before, mode].every(m => ['000000', '100644', '100755'].includes(m)) ||
        [from, path, patch].some(value => value.includes('\uFFFD')) || patch.includes('\0')) continue
    const revision = hash(JSON.stringify([identity, record, from, path, hash(patch)]))
    const hunks = before === mode && status === 'M' && parseChanges(patch).length
      ? patch.split('\n').flatMap((header, line) => header.startsWith('@@ ') ? [{ line, header }] : []) : []
    changes.set(path, { mode, old, oid, remove: status.startsWith('R') ? from : undefined, patch,
      file: { path, revision, hunks } })
  }
  if (next !== patches.length) throw new Error(unsupported)
  return changes
}

async function prepare(git: Git, request: GitCommitRequest) {
  const { root, head, picks } = request
  const identity = await verifyCheckout(git, request)
  const base = head ?? (await git(['hash-object', '-t', 'tree', '--stdin'], false, '')).trim()
  const changes = await staged(git, base, identity)
  const files = Array.from(changes.values(), change => change.file)
  if (!picks.length) return { identity, tree: '', preview: { files, diff: '', revision: hash(identity) } }

  // Start at HEAD, adding only the selected index entries. A partial file
  // starts with the parent blob and takes only the reviewed staged hunks.
  const updates = new Map<string, string>()
  for (const { path, revision, hunks } of picks) {
    const change = changes.get(path)
    if (!change || change.file.revision !== revision) throw new Error(stale)
    const { mode, remove, old, patch, file } = change
    let { oid } = change
    if (hunks) {
      const available = new Set(file.hunks.map(h => h.line))
      if (hunks.some(line => !available.has(line))) throw new Error(stale)
      if (hunks.length < available.size) {
        const before = await git(['cat-file', 'blob', old])
        if (before.includes('\uFFFD')) throw new Error(unsupported)
        const result = spliceHunks(patch, before, hunks)
        oid = (await git(['hash-object', '-w', '--stdin'], false, result)).trim()
      }
    }
    if (remove) updates.set(remove, '000000 ' + '0'.repeat(base.length))
    updates.set(path, mode + ' ' + oid)
  }

  return withTemporaryIndex(root, async index => {
    await index(['read-tree', base])
    // Sort the zero-mode removals before any additions to the same directory.
    const entries = Array.from(updates, ([path, entry]) => entry + '\t' + path + '\0').sort()
    await index(['update-index', '-z', '--index-info'], false, entries.join(''))
    const tree = (await index(['write-tree'])).trim()
    const [diff, raw] = await Promise.all([
      index(['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-color',
        '--ignore-submodules=none', '--submodule=short', base, tree, '--']),
      index(['diff-tree', '-r', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff',
        '--ignore-submodules=none', base, tree, '--']),
    ])
    // Git may silently remove another path to resolve a file/directory
    // collision. Check every resulting entry, decomposing renames first.
    const records = raw.split('\0')
    const mismatch = 'Select all related additions and deletions when replacing a file or folder.'
    for (let i = 0; i < records.length - 1; i += 2) {
      const [, mode, , oid] = records[i].split(' ')
      const path = records[i + 1]
      if (updates.get(path) !== mode + ' ' + oid) throw new Error(mismatch)
      updates.delete(path)
    }
    if (updates.size) throw new Error(mismatch)
    if (!diff || diff.includes('\uFFFD') || diff.includes('\0')) throw new Error(unsupported)
    const revision = hash(JSON.stringify([identity, picks, tree, hash(diff)]))
    return { identity, tree, preview: { files, diff, revision } }
  })
}

export async function gitCommitPreview(folder: GitWorkspace, editedPaths: string[], request: GitCommitRequest): Promise<GitCommitPreview> {
  return (await prepare(await checkout(folder, editedPaths, request), request)).preview
}

// The prepare response means Git has locked both HEAD and its referent and
// verified the old object ID. Check the branch while those locks are held.
// Closing stdin without a commit command aborts the transaction.
async function updateHead(root: string, head: string | null, oid: string, verify: () => Promise<void>) {
  const { binary, options, env } = gitCommand(root)
  env.GIT_NO_REPLACE_OBJECTS = '1'
  const child = spawn(binary, [...options, 'update-ref', '-m', 'commit', '--stdin'], { env, windowsHide: true })
  const finished = new Promise<void>(resolve => {
    child.once('error', () => resolve())
    child.once('close', () => resolve())
  })
  child.stderr.resume()
  child.stdin.on('error', () => {})
  const output = createInterface({ input: child.stdout })
  try {
    child.stdin.write('start\nupdate HEAD ' + oid + ' ' + (head ?? '0'.repeat(oid.length)) + '\nprepare\n')
    for await (const line of output) {
      if (line === 'prepare: ok') {
        await verify()
        child.stdin.end('commit\n')
      }
      if (line === 'commit: ok') return
    }
    throw new Error('Could not update the local branch. Check the checkout and refresh Git changes.')
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end()
    await finished
  }
}

export async function gitCommit(folder: GitWorkspace, editedPaths: string[], request: GitCommitRequest, action: GitCommitAction,
  current?: () => boolean): Promise<string> {
  const git = await checkout(folder, editedPaths, request)
  if (!request.picks.length || !validCommitAction(action)) throw new Error('Select staged changes and enter a commit message.')
  return withIndexLock(request.root, git, async ({ assertCurrent }) => {
    const { identity, tree, preview } = await prepare(git, request)
    if (preview.revision !== action.revision || current && !current()) throw new Error(stale)
    const { head, root } = request
    const message = action.message.endsWith('\n') ? action.message : action.message + '\n'
    const oid = (await git(['-c', 'i18n.commitEncoding=UTF-8', 'commit-tree', '--no-gpg-sign', tree,
      ...(head ? ['-p', head] : [])], false, message).catch(() => '')).trim()
    if (!commitId.test(oid)) {
      throw new Error('Could not create the local commit. Check Git user.name, user.email and repository permissions.')
    }
    await updateHead(root, head, oid, async () => {
      if (await verifyCheckout(git, request) !== identity || current && !current()) throw new Error(stale)
      assertCurrent()
    })
    return oid
  })
}
