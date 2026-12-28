import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { checkouts, gitCommand, reader, status } from './git-changes'
import type { GitRepository } from './git-types'

export type WorktreeCheckout = {
  root: string
  branch: string
  revision: string
  gitDir: string
  identity: string
}

const execute = promisify(execFile)
export const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

// Capture each HEAD independently. Unborn branches, missing Git or inaccessible
// repositories shouldn't prevent the result itself from being saved.
export async function resultRevisions(folder: string, editedPaths: string[]) {
  const revisions: { root: string; head: string }[] = []
  for (const root of (await checkouts(folder, editedPaths)).keys()) {
    try {
      const { binary, env, options } = gitCommand(root)
      const { stdout } = await execute(binary, [...options, '--no-replace-objects', 'rev-parse',
        '--show-toplevel', '--verify', 'HEAD^{commit}'],
        { env, encoding: 'utf8', windowsHide: true })
      const [top, head] = stdout.split(/\r?\n/)
      if (!relative(root, top) && commitId.test(head)) revisions.push({ root, head })
    } catch { /* A result may have no Git revision. */ }
  }
  return revisions
}

function worktreeIdentity(folder: string, branch: string) {
  const { binary, env, options } = gitCommand(folder)
  const output = execFileSync(binary, [...options, 'rev-parse', '--path-format=absolute',
    '--show-toplevel', '--git-dir', '--git-common-dir', '--symbolic-full-name', 'HEAD'],
    { env, windowsHide: true, encoding: 'utf8', stdio: 'pipe' })
  const [top, admin, common, ref] = output.split(/\r?\n/)
  if (relative(folder, top) || relative(folder, realpathSync.native(folder)) || ref !== 'refs/heads/' + branch) {
    throw new Error('The worktree folder or branch has changed.')
  }
  const gitDir = realpathSync.native(admin)
  // The working directory and Git's per-worktree directory must still be the
  // same ones. HEAD and the index may legitimately change with each commit.
  const identity = [folder, join(folder, '.git'), gitDir, common].map(path => {
    const { dev, ino, birthtimeNs } = statSync(path, { bigint: true })
    return [dev, ino, birthtimeNs].join(':')
  }).join('/')
  return { gitDir, identity }
}

export function verifyWorktree(folder: string, checkout: WorktreeCheckout): void {
  try {
    const { gitDir, identity } = worktreeIdentity(folder, checkout.branch)
    if (gitDir === checkout.gitDir && identity === checkout.identity) return
  } catch { /* Missing, moved or switched. Never fall back to another checkout. */ }
  throw new Error('The experiment worktree or branch is no longer available. Check ' + folder + '.')
}

function outsideSource(root: string, folder: string) {
  const location = realpathSync.native(folder)
  const path = relative(root, location)
  if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)) {
    throw new Error('The worktree location must be outside the original checkout.')
  }
  return location
}

export async function createWorktree(parent: string, repo: GitRepository, revision: string, branch: string,
  beforeCreate?: () => void, authorizeWrite?: () => void): Promise<{ folder: string; checkout: WorktreeCheckout }> {
  const { root } = repo
  if (!isAbsolute(parent) || relative(root, realpathSync.native(root))) throw new Error('Invalid worktree location.')

  const git = await reader(root, true)
  if (typeof branch !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{N}._+/-]*$/u.test(branch) ||
    /^(?:refs\/|HEAD$|[A-Z_]+_HEAD$)/i.test(branch) || commitId.test(branch.toLowerCase()) ||
    await git(['check-ref-format', '--branch', branch]).catch(() => '') !== branch + '\n') {
    throw new Error('Enter a valid new local branch name.')
  }
  if (await git(['for-each-ref', '--format=%(refname)', 'refs/heads/' + branch])) {
    throw new Error('That branch already exists. Choose another name.')
  }
  if (!commitId.test(revision) ||
    (await git(['rev-parse', '--verify', revision + '^{commit}']).catch(() => '')).trim() !== revision) {
    throw new Error('The selected commit is no longer available locally.')
  }

  const current = await status(root, new Set(), git)
  if (repo.branch !== current.branch || repo.head !== current.head || repo.changes.length !== current.changes.length ||
    current.changes.some(({ path, group, status, originalPath }, i) => {
      const change = repo.changes[i]
      return path !== change.path || group !== change.group || status !== change.status || originalPath !== change.originalPath
    })) throw new Error('The branch, commit or file list has changed. Review the experiment again.')

  beforeCreate?.()
  authorizeWrite?.()
  let ancestor = parent
  while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor)
  outsideSource(root, ancestor)
  mkdirSync(parent, { recursive: true })
  const folder = mkdtempSync(join(outsideSource(root, parent), 'experiment-'))
  try {
    // Resolve filters again inside the new checkout. Conditional includes can
    // select different drivers by branch or gitdir. Never force or reset a tree.
    await git(['worktree', 'add', '--no-checkout', '--no-track', '-b', branch, '--', folder, revision])
    const linked = await reader(folder, true)
    authorizeWrite?.()
    await linked(['read-tree', revision])
    authorizeWrite?.()
    await linked(['checkout-index', '--all', '--index'])
    const checkout = { root, branch, revision, ...worktreeIdentity(folder, branch) }
    return { folder, checkout }
  } catch {
    throw new Error('Could not finish setting up branch ' + branch + '. Check ' + folder + ' before retrying.')
  }
}
