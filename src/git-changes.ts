import { constants as buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import {
  closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, readFileSync,
  realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { GitChange, GitFileRequest, GitRepository } from './git-types'

const execute = promisify(execFile)

function executable() {
  if (process.platform !== 'win32') return 'git'
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    const path = join(directory, 'git.exe')
    if (existsSync(path)) return path
  }
  throw new Error('Cannot find Git on PATH.')
}

export function gitCommand(root: string) {
  const binary = executable()
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
  }
  const options = ['-C', root, '--no-pager', '--literal-pathspecs', '--no-optional-locks',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'submodule.recurse=false', '-c', 'status.submoduleSummary=false']

  return { binary, env, options }
}

export async function reader(root: string, exactRevision = false, index?: string) {
  const { binary, env, options } = gitCommand(root)
  if (exactRevision) env.GIT_NO_REPLACE_OBJECTS = '1'
  if (index) {
    env.GIT_INDEX_FILE = index
    options.push('-c', 'core.splitIndex=false')
  }
  async function git(args: string[], allowOne = false, input?: string | Buffer) {
    try {
      const command = execute(binary, [...options, ...args], {
        env, windowsHide: true, encoding: 'utf8', maxBuffer: buffer.MAX_STRING_LENGTH,
      })
      let writeFailed = false
      if (input !== undefined) {
        // Git can reject a command before reading its input. Report the
        // command failure below instead of leaking an unhandled pipe error.
        command.child.stdin!.on('error', () => { writeFailed = true }).end(input)
      }
      const { stdout } = await command
      if (writeFailed) throw new Error('Could not send input to Git.')
      return stdout
    } catch (error) {
      // No matching config keys and a successful --no-index diff both return 1.
      const { code, stdout } = error as { code?: number | string; stdout?: string }
      if (allowOne && code === 1 && stdout !== undefined) return stdout
      if (code === 'ENOENT') throw new Error('Cannot find Git on PATH.')
      throw new Error('Could not read Git ' + args[0] + ' in ' + root + '.')
    }
  }

  const [top, drivers] = await Promise.all([
    git(['rev-parse', '--show-toplevel']),
    git(['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'], true),
  ])
  if (relative(root, top.replace(/\r?\n$/, ''))) throw new Error('Git reported a different working tree for ' + root + '.')

  // Even status can launch clean/process drivers. Override each configured
  // driver by name, including names with spaces or '='. Never run a shell.
  const keys = [...new Set(drivers.split('\0').filter(Boolean))]
  env.GIT_CONFIG_COUNT = String(keys.length)
  keys.forEach((key, i) => {
    env['GIT_CONFIG_KEY_' + i] = key
    env['GIT_CONFIG_VALUE_' + i] = key.endsWith('.required') ? 'false' : ''
  })
  return git
}

type Git = Awaited<ReturnType<typeof reader>>

// Let Git read and update an isolated index. Callers can initialize it
// either with read-tree or with an exact copy of the locked checkout index.
export async function withTemporaryIndex<T>(root: string, run: (git: Git, path: string) => Promise<T>) {
  const directory = mkdtempSync(join(tmpdir(), 'graphit-index-'))
  const path = join(directory, 'index')
  try {
    return await run(await reader(root, true, path), path)
  } finally {
    if (existsSync(path + '.lock')) unlinkSync(path + '.lock')
    if (existsSync(path)) unlinkSync(path)
    rmdirSync(directory)
  }
}

type IndexLock = { before?: Buffer; assertCurrent: () => void; install: (bytes: Buffer) => void }

// Honor Git's own lock protocol, including the per-checkout index in a
// linked worktree. Never remove another process's lock or replace its work.
export async function withIndexLock<T>(root: string, git: Git, run: (lock: IndexLock) => Promise<T>) {
  const index = (await git(['rev-parse', '--path-format=absolute', '--git-path', 'index'])).replace(/\r?\n$/, '')
  if (!isAbsolute(index) || basename(index) !== 'index' || relative(dirname(index), realpathSync.native(dirname(index))) ||
      relative(root, realpathSync.native(root))) throw new Error('Cannot locate a safe Git index.')
  const lock = index + '.lock'
  let fd: number, installed = false
  try {
    const original = lstatSync(index, { throwIfNoEntry: false })
    fd = openSync(lock, 'wx', original && (original.mode & 0o777))
  } catch {
    throw new Error('Cannot lock the Git index. Check for another Git operation and refresh Git changes.')
  }
  const { dev, ino } = fstatSync(fd, { bigint: true })
  const ownsLock = () => {
    const entry = lstatSync(lock, { bigint: true, throwIfNoEntry: false })
    return entry?.isFile() && (!entry.dev || entry.dev === dev) && entry.ino === ino && entry.nlink === 1n
  }
  function readIndex() {
    const entry = lstatSync(index, { throwIfNoEntry: false })
    if (!entry) return
    if (!entry.isFile() || entry.nlink !== 1) throw new Error('Cannot safely read this Git index.')
    return readFileSync(index)
  }
  try {
    const before = readIndex()
    function assertCurrent() {
      const latest = readIndex()
      if (!ownsLock() || (before ? !latest?.equals(before) : latest)) {
        throw new Error('The Git index changed. Refresh Git changes.')
      }
    }
    function install(bytes: Buffer) {
      if (!ownsLock()) throw new Error('The Git index lock changed. Refresh Git changes.')
      writeFileSync(fd, bytes)
      fsyncSync(fd)
      closeSync(fd)
      fd = -1
      assertCurrent()
      renameSync(lock, index)
      installed = true
    }
    return await run({ before, assertCurrent, install })
  } finally {
    if (fd !== -1) closeSync(fd)
    if (!installed && ownsLock()) unlinkSync(lock)
  }
}

export type GitWorkspace = string | { folder: string; includeCheckout: (root: string) => Promise<boolean> }

// Both a checkout's .git directory and a linked worktree's .git file
// identify a candidate. Walk up even if an edited file's parent was deleted.
export async function checkouts(workspace: GitWorkspace, editedPaths: string[]) {
  const folder = typeof workspace === 'string' ? workspace : workspace.folder
  const roots = new Map<string, Set<string>>()
  const visited = new Map<string, string | undefined>()
  const locations = new Map<string, string>()
  async function locate(directory: string): Promise<string | undefined> {
    if (visited.has(directory)) return visited.get(directory)
    const marker = await lstat(join(directory, '.git')).catch(() => undefined)
    const parent = dirname(directory)
    const root = marker?.isDirectory() || marker?.isFile() ? directory
      : directory !== parent ? await locate(parent) : undefined
    visited.set(directory, root)
    return root
  }

  for (const file of [undefined, ...editedPaths]) {
    const path = file ?? folder
    if (!isAbsolute(path) || (sep === '\\' && !/^[a-z]:[\\/]/i.test(path))) continue
    const directory = file ? dirname(resolve(path)) : resolve(path)
    // Resolve parent aliases, never a file symlink or its destination.
    if (!locations.has(directory)) locations.set(directory, await realpath(directory).catch(() => directory))
    const location = locations.get(directory)!
    if (sep === '\\' && !/^[a-z]:[\\/]/i.test(location)) continue
    const root = await locate(location)
    if (!root) continue
    if (!roots.has(root)) roots.set(root, new Set())
    if (file) roots.get(root)!.add(relative(root, join(location, basename(file))).split(sep).join('/'))
  }
  // Check only discovered roots, before any Git command. A completed edit
  // can identify another checkout but cannot grant access to it.
  if (typeof workspace !== 'string') {
    for (const root of roots.keys()) if (!await workspace.includeCheckout(root)) roots.delete(root)
  }
  return roots
}

const statuses: Record<string, string> = {
  M: 'Modified', T: 'Type changed', A: 'Added', D: 'Deleted', R: 'Renamed', C: 'Copied',
  DD: 'Both deleted', AU: 'Added by us', UD: 'Deleted by them', UA: 'Added by them',
  DU: 'Deleted by us', AA: 'Both added', UU: 'Both modified',
}

export async function status(root: string, edits: Set<string>, git: Awaited<ReturnType<typeof reader>>) {
  const raw = await git(['status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind',
    '--untracked-files=all', '--renames', '--ignore-submodules=dirty'])
  const repo: GitRepository = { root, branch: null, head: null, changes: [] }
  const records = raw.split('\0')
  for (let i = 0; i < records.length; i++) {
    const record = records[i]
    if (record.startsWith('# branch.head ')) {
      const branch = record.slice('# branch.head '.length)
      if (branch !== '(detached)') repo.branch = branch
    } else if (record.startsWith('# branch.oid ')) {
      const oid = record.slice('# branch.oid '.length)
      if (oid !== '(initial)') repo.head = oid
    } else if (record.startsWith('? ')) {
      const path = record.slice(2)
      repo.changes.push({ path, group: 'untracked', status: 'Untracked', reportedEdit: edits.has(path) })
    } else if (/^[12u] /.test(record)) {
      // Porcelain v2 has a fixed number of fields per record type before
      // the literal path. A rename consumes a second NUL-delimited path.
      const type = record[0]
      const fields = record.split(' ', type === '1' ? 8 : type === '2' ? 9 : 10)
      const path = record.slice(fields.join(' ').length + 1)
      const original = type === '2' ? records[++i] : undefined
      const add = (group: GitChange['group'], code: string) => {
        if (code === '.') return
        const rename = original && (code === 'R' || code === 'C') ? { originalPath: original } : {}
        repo.changes.push({ path, ...rename, group, status: statuses[code] ?? code, reportedEdit: edits.has(path) })
      }
      if (type === 'u') add('conflicted', fields[1])
      else {
        add('staged', fields[1][0])
        add('unstaged', fields[1][1])
      }
    }
  }
  return repo
}

export async function gitChanges(folder: GitWorkspace, editedPaths: string[]): Promise<GitRepository[]> {
  const repos: GitRepository[] = []
  for (const [root, edits] of await checkouts(folder, editedPaths)) {
    repos.push(await status(root, edits, await reader(root)))
  }
  return repos
}

export async function gitSelection(folder: GitWorkspace, editedPaths: string[], request: unknown, exactRevision = false) {
  const { root, path, group, view, branch, head } = (request ?? {}) as Partial<GitFileRequest>
  if (typeof root !== 'string' || typeof path !== 'string' || (view !== 'history' && view !== 'diff')) {
    throw new Error('Invalid Git file request.')
  }
  const edits = (await checkouts(folder, editedPaths)).get(root)
  if (!edits) throw new Error('Git repository unavailable.')
  const git = await reader(root, exactRevision)
  const repo = await status(root, edits, git)
  if ((branch !== undefined && repo.branch !== branch) || (head !== undefined && repo.head !== head)) {
    throw new Error('The checkout has changed. Refresh Git changes.')
  }
  const change = repo.changes.find(c => c.path === path && c.group === group)
  if (!change) throw new Error('This Git change is no longer available. Refresh Git changes.')
  return { repo, change, git, view }
}

export async function gitFile(folder: GitWorkspace, editedPaths: string[], request: unknown): Promise<string> {
  return readGitFile(await gitSelection(folder, editedPaths, request))
}

export async function readGitFile({ repo, change, git, view }: Awaited<ReturnType<typeof gitSelection>>) {
  const { root } = repo
  const { path, group } = change
  const flags = ['--no-ext-diff', '--no-textconv', '--no-color']
  if (view === 'history') {
    if (!repo.head) return ''
    // The index may already use a new name for an unstaged change.
    const previous = repo.changes.find(c => c.path === path && c.originalPath)?.originalPath
    return git(['log', ...flags, '--no-show-signature', '--no-notes', '--no-decorate',
      '--format=%h %as %an  %s', '--follow', '--', previous ?? path])
  }
  if (group === 'untracked') {
    // --no-index accepts arbitrary filesystem operands. Never recurse into
    // an embedded repository or read through a link or a special file.
    const file = join(root, path)
    const info = await lstat(file)
    if (!info.isFile() || info.nlink !== 1 || relative(file, await realpath(file))) {
      throw new Error('Cannot show this untracked file.')
    }
    return git(['diff', ...flags, '--no-index', '--', '/dev/null', path === '-' ? './-' : path], true)
  }
  const diff = ['diff', ...flags, '--find-renames', '--ignore-submodules=dirty', '--submodule=short']
  if (group === 'conflicted') {
    const combined = await git([...diff, '--cc', '--', path])
    // A modify/delete conflict has only one side. Compare to the merge base
    // when Git's combined diff only reports an unmerged path.
    return combined.startsWith('diff --') ? combined : git([...diff, '--base', '--', path])
  }
  const paths = change.originalPath ? [change.originalPath, path] : [path]
  if (group === 'staged') diff.push('--cached')
  return git([...diff, '--', ...paths])
}
