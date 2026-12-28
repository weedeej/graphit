import { constants as buffer, isUtf8 } from 'node:buffer'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { AdoptionConflict, adoptionFile, applyAdoptionFiles, validateAdoptionPaths, type AdoptionEdit } from './adoption-files'
import { gitCommand, reader, withIndexLock } from './git-changes'
import { parseChanges, type DiffBlock } from './git-evidence'
import { commitId, verifyWorktree } from './git-worktree'
import type { Experiment } from './shared'

export type Alternative = { id: string; folder: string; experiment: Experiment }
type Change = { id: string; start: number; end: number }
type ComparisonFile = { path: string; diff: string; changes: Change[]; conflict?: string }
export type GitComparison = {
  root: string
  branch: string | null
  head: string
  revision: string
  alternatives: { id: string; branch: string; base: string; files: ComparisonFile[]; conflict?: string }[]
}
export type Adoption = { revision: string; ids: string[]; apply?: string }
export type AdoptionReview = { diff: string; conflicts: string[]; token?: string; applied?: boolean }

const execute = promisify(execFile)
const stale = 'The comparison or local files changed. Refresh and review the combined diff again.'
const overlap = 'Selected changes overlap one another or local edits. Choose compatible changes.'
const unsupported = 'Only regular files without file type or permission changes can be adopted.'

function hash(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}

function message(error: unknown) {
  return error instanceof AdoptionConflict ? error.message : 'Cannot verify changes. Check the checkout and file permissions.'
}

function identity(paths: string[]) {
  return paths.map(path => {
    const stat = statSync(path, { bigint: true })
    return [stat.dev, stat.ino, stat.birthtimeNs].join('/')
  }).join('/')
}

async function repository(root: string) {
  if (!isAbsolute(root) || relative(root, realpathSync.native(root))) throw new AdoptionConflict('The checkout moved.')
  const git = await reader(root, true)
  const args = ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir',
    'HEAD^{commit}', '--symbolic-full-name', 'HEAD']
  const [info, config] = await Promise.all([
    git(args),
    git(['config', '--get', 'core.autocrlf'], true),
  ])
  const [admin, common, head, ref] = info.split(/\r?\n/)
  if (!commitId.test(head)) throw new AdoptionConflict('A local starting commit is required.')
  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null
  const paths = [root, join(root, '.git'), admin, common]
  const location = identity(paths)
  const key = JSON.stringify([root, info, config, location])
  const autocrlf = /^(?:true|yes|on|1|input)$/i.test(config.trim())
  const index = join(admin, 'index')
  function indexStamp() {
    const stat = lstatSync(index, { bigint: true, throwIfNoEntry: false })
    return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/')
  }
  const stamp = indexStamp()
  function assertCurrent() {
    const { binary, options, env } = gitCommand(root)
    const current = execFileSync(binary, [...options, '--no-replace-objects', ...args],
      { env, windowsHide: true, encoding: 'utf8', stdio: 'pipe' })
    if (current !== info || identity(paths) !== location || indexStamp() !== stamp) throw new Error(stale)
  }
  return { root, git, head, branch, key, autocrlf, common: realpathSync.native(common), assertCurrent }
}

type Repository = Awaited<ReturnType<typeof repository>>

// Read raw bytes, including images. Never apply a checkout filter or replacement object.
async function blob(root: string, id: string) {
  if (!commitId.test(id)) throw new AdoptionConflict(unsupported)
  const { binary, options, env } = gitCommand(root)
  env.GIT_NO_REPLACE_OBJECTS = '1'
  const { stdout } = await execute(binary, [...options, 'cat-file', 'blob', id], {
    env, windowsHide: true, encoding: 'buffer', maxBuffer: buffer.MAX_STRING_LENGTH,
  })
  return stdout
}

async function fileState({ git, autocrlf }: Repository, path: string) {
  const [index, attributes] = await Promise.all([
    git(['ls-files', '-vs', '-z', '--', path]),
    git(['check-attr', '-z', 'filter', 'ident', 'working-tree-encoding', 'text', 'eol', 'diff', '--', path]),
  ])
  const indexed = /^H (100(?:644|755)) ([a-f0-9]+) 0\t([^\0]+)\0$/.exec(index)
  if (index && (!indexed || indexed[3] !== path)) {
    throw new AdoptionConflict('Resolve Git conflicts and check the file type and index flags before adopting this file.')
  }
  const values = attributes.split('\0').filter((_, i) => i % 3 === 2)
  if (values.slice(0, 3).some(value => value !== 'unset' && value !== 'unspecified')) {
    throw new AdoptionConflict('Git transforms this file on checkout. Review it in Git to protect its contents.')
  }
  const [, , , text, eol, diff] = values
  const normalize = text !== 'unset' && (text !== 'unspecified' || eol === 'lf' || eol === 'crlf' || autocrlf)
  return { index, attributes, mode: indexed?.[1], oid: indexed?.[2], normalize, binary: diff === 'unset' }
}

function binary(bytes?: Buffer) {
  return !!bytes && (!isUtf8(bytes) || bytes.includes(0))
}

function lines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function canonical(bytes: Buffer, normalize: boolean) {
  const text = bytes.toString()
  return normalize ? text.replace(/\r\n/g, '\n') : text
}

function splice(original: string, blocks: DiffBlock[]) {
  const source = lines(original)
  const parts: string[] = []
  let cursor = 0
  function append(text: string) {
    if (!text) return
    if (parts.length && !parts.at(-1)!.endsWith('\n')) throw new AdoptionConflict(overlap)
    parts.push(text)
  }
  for (const { oldStart, removed, added } of blocks) {
    if (oldStart < cursor || oldStart > source.length ||
      removed.some((line, i) => line !== source[oldStart + i])) throw new AdoptionConflict(overlap)
    append(source.slice(cursor, oldStart).join(''))
    append(added.join(''))
    cursor = oldStart + removed.length
  }
  append(source.slice(cursor).join(''))
  return parts.join('')
}

// Diff only the verified bytes. Git may otherwise read a changing file, run a
// text converter, or consult a different worktree's index and line endings.
async function textDelta({ git }: Repository, from: string, to: string) {
  if (from === to) return { body: '', blocks: [] as DiffBlock[] }
  const dir = mkdtempSync(join(tmpdir(), 'graphit-compare-'))
  try {
    const oldFile = join(dir, 'before'), newFile = join(dir, 'after')
    writeFileSync(oldFile, from, { flag: 'wx', mode: 0o600 })
    writeFileSync(newFile, to, { flag: 'wx', mode: 0o600 })
    const output = await git(['-c', 'core.autocrlf=false', 'diff', '--no-index', '--text',
      '--no-ext-diff', '--no-textconv', '--no-color', '--', oldFile, newFile], true)
    const body = output.slice(output.indexOf('\n@@ ') + 1)
    const blocks = parseChanges(body)
    if (!blocks.length || splice(from, blocks) !== to) throw new AdoptionConflict('The Git diff does not match the file.')
    return { body, blocks }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function label(path: string) {
  return /[\x00-\x1f"\\]/.test(path) ? JSON.stringify(path) : path
}

async function difference(repo: Repository, path: string, before: Buffer | undefined, after: Buffer | undefined,
  mode: string, binaryFile: boolean, normalize = false) {
  const a = label('a/' + path), b = label('b/' + path)
  let diff = 'diff --git ' + a + ' ' + b + '\n'
  if (!before) diff += 'new file mode ' + mode + '\n'
  if (!after) diff += 'deleted file mode ' + mode + '\n'
  const from = before ? a : '/dev/null', to = after ? b : '/dev/null'
  if (binaryFile) {
    diff += 'index ' + (before ? hash(before) : '0') + '..' + (after ? hash(after) : '0') + '\n'
    diff += 'Binary files ' + from + ' and ' + to + ' differ\n'
    return { diff, blocks: [] as DiffBlock[] }
  }
  const delta = await textDelta(repo, before ? canonical(before, normalize) : '', after ? canonical(after, normalize) : '')
  if (delta.body) diff += '--- ' + from + '\n+++ ' + to + '\n'
  const offset = diff.split('\n').length - 1
  const blocks = delta.blocks.map(block => ({ ...block, start: block.start + offset, end: block.end + offset }))
  return { diff: diff + delta.body, blocks }
}

type Proposal = {
  alternative: Alternative
  path: string
  key: string
  mode: string
  baseId?: string
  before?: Buffer
  after?: Buffer
  binary: boolean
  normalize: boolean
}
type Choice = { file: Proposal; block?: DiffBlock }

async function changedPaths({ git }: Repository, base: string) {
  if (!commitId.test(base)) throw new AdoptionConflict('Invalid experiment starting commit.')
  const [tracked, others, unresolved] = await Promise.all([
    git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=dirty',
      '--raw', '--no-abbrev', '-z', base, '--']),
    git(['ls-files', '--others', '--exclude-standard', '-z']),
    git(['ls-files', '-u', '-z']),
  ])
  const files = new Map<string, string>()
  const fields = tracked.split('\0')
  for (let i = 0; i < fields.length - 1; i += 2) files.set(fields[i + 1], fields[i])
  for (const path of others.split('\0')) if (path && !files.has(path)) files.set(path, '')
  for (const line of unresolved.split('\0')) if (line) files.set(line.slice(line.indexOf('\t') + 1), 'U')
  return files
}

async function inspectChange(repo: Repository, alternative: Alternative, path: string, raw: string,
  choices: Map<string, Choice>): Promise<ComparisonFile | undefined> {
  if (raw === 'U') throw new AdoptionConflict('Resolve the Git merge conflict in this worktree first.')
  if (path.includes('\uFFFD')) throw new AdoptionConflict('Cannot verify the file name.')
  const [oldMode, newMode, oldId] = raw.slice(1).split(' ')
  const baseId = oldMode && oldMode !== '000000' ? oldId : undefined
  if (raw && (![oldMode, newMode].every(mode => /^(?:000000|100644|100755)$/.test(mode)) ||
    (baseId && newMode !== '000000' && oldMode !== newMode))) throw new AdoptionConflict(unsupported)
  const { key, bytes: after, mode: bits } = adoptionFile(repo.root, path)
  const [before, state] = await Promise.all([baseId ? blob(repo.root, baseId) : undefined, fileState(repo, path)])
  if (!before && !after) return
  const mode = baseId ? oldMode : raw ? newMode : process.platform !== 'win32' && bits & 0o111 ? '100755' : '100644'
  const binaryFile = state.binary || binary(before) || binary(after)
  if (before && after && before.equals(after)) return
  const normalize = state.normalize && !!before && !before.includes('\r\n')
  if (!binaryFile && normalize && after && canonical(after, true) === before.toString()) {
    throw new AdoptionConflict('Git normalizes these line endings. Review the file in Git.')
  }
  const { diff, blocks } = await difference(repo, path, before, after, mode, binaryFile, normalize)
  const file: Proposal = { alternative, path, key, mode, baseId, before, after, binary: binaryFile, normalize }
  const fingerprint = hash(JSON.stringify([alternative.id, repo.key, path, raw, key, state, diff]))
  const selections = before && after && !binaryFile ? blocks : [undefined]
  const changes = selections.map(block => {
    const { start, end } = block ?? { start: 1, end: diff.split('\n').length - 1 }
    const id = hash(JSON.stringify([fingerprint, start, end]))
    choices.set(id, { file, block })
    return { id, start, end }
  })
  return { path, diff, changes }
}

async function snapshot(alternatives: Alternative[]) {
  const root = alternatives[0]?.experiment.checkout.root
  if (!root || new Set(alternatives.map(a => a.id)).size !== alternatives.length ||
    alternatives.some(a => a.experiment.checkout.root !== root)) throw new Error('Choose alternatives from one checkout.')
  const destination = await repository(root)
  const choices = new Map<string, Choice>()
  const results: GitComparison['alternatives'] = []
  for (const alternative of alternatives) {
    const { id, folder, experiment: { checkout } } = alternative
    const { branch, revision: base } = checkout
    const files: ComparisonFile[] = []
    try {
      try { verifyWorktree(folder, checkout) } catch {
        throw new AdoptionConflict('The experiment worktree or branch is no longer available. Check the project folder and branch.')
      }
      const repo = await repository(folder)
      if (!relative(folder, root) || relative(repo.common, destination.common) || repo.branch !== branch) {
        throw new AdoptionConflict('The experiment and original checkout no longer share a Git repository.')
      }
      for (const [path, raw] of await changedPaths(repo, base)) {
        try {
          const file = await inspectChange(repo, alternative, path, raw, choices)
          if (file) files.push(file)
        } catch (error) {
          files.push({ path, diff: '', changes: [], conflict: message(error) })
        }
      }
      results.push({ id, branch, base, files })
    } catch (error) {
      results.push({ id, branch, base, files: [], conflict: message(error) })
    }
  }
  const revision = hash(JSON.stringify([destination.key, results]))
  const comparison = { root, branch: destination.branch, head: destination.head, revision, alternatives: results }
  return { comparison, destination, choices }
}

export async function compareGit(alternatives: Alternative[]): Promise<GitComparison> {
  return (await snapshot(alternatives)).comparison
}

function intersects(a: DiffBlock, b: DiffBlock) {
  if (!a.removed.length && !b.removed.length) return a.oldStart === b.oldStart
  if (a.oldStart < b.oldStart + b.removed.length && b.oldStart < a.oldStart + a.removed.length) return true
  if (a.removed.length && b.removed.length) return false
  // A replacement can already include the neighboring insertion. Check the
  // touching suffix and prefix so a shared run of lines isn't applied twice.
  const [left, right] = a.oldStart + a.removed.length === b.oldStart ? [a, b] : [b, a]
  if (left.oldStart + left.removed.length !== right.oldStart) return false
  const limit = Math.min(left.added.length, right.added.length)
  for (let count = 1; count <= limit; count++) {
    if (left.added.at(-count) === right.added[0] && left.added.at(-1) === right.added[count - 1] &&
      left.added.slice(-count).every((line, i) => line === right.added[i])) return true
  }
  return false
}

// Each alternative can start at a different commit. Map its selected ranges
// through that commit's local delta before comparing selections with each other.
async function mapChanges(repo: Repository, file: Proposal, selected: DiffBlock[], local: Buffer, convert: boolean) {
  const base = file.before!
  const normalize = convert && !base.includes('\r\n')
  const actual = lines(local.toString())
  const current = canonical(local, normalize)
  const normalized = normalize ? lines(current) : actual
  const proposed = lines(file.after!.toString())
  const { blocks } = await textDelta(repo, base.toString(), current)
  let offset = 0, cursor = 0
  return selected.map(block => {
    while (cursor < blocks.length) {
      const change = blocks[cursor]
      if (intersects(change, block)) throw new AdoptionConflict(overlap)
      if (change.oldStart + change.removed.length > block.oldStart) break
      offset += change.added.length - change.removed.length
      cursor++
    }
    const oldStart = block.oldStart + offset
    if (oldStart < 0 || oldStart > actual.length ||
      block.removed.some((line, i) => normalized[oldStart + i] !== line)) throw new AdoptionConflict(overlap)
    const removed = actual.slice(oldStart, oldStart + block.removed.length)
    const anchor = removed[0]?.endsWith('\n') ? removed[0] : actual[oldStart - 1] ?? actual[oldStart]
    const added = file.normalize && normalize && anchor?.endsWith('\n')
      ? block.added.map(line => anchor.endsWith('\r\n') ? line.replace(/\n$/, '\r\n') : line)
      : proposed.slice(block.newStart, block.newStart + block.added.length)
    return { ...block, oldStart, removed, added }
  })
}

type Selection = Map<Proposal, DiffBlock[]>

async function combine(repo: Repository, path: string, selection: Selection) {
  const before = adoptionFile(repo.root, path)
  const [state, tree] = await Promise.all([
    fileState(repo, path),
    repo.git(['ls-tree', '-z', repo.head, '--', path]),
  ])
  const [file] = selection.keys()
  const local = before.bytes
  let next: Buffer | undefined
  if (!file.before) {
    if (local || state.index || tree) throw new AdoptionConflict('A local file or tracked path already exists here.')
    if (selection.size !== 1) throw new AdoptionConflict(overlap)
    next = file.after
  } else {
    if (!local || !state.index || !/^100(?:644|755) blob /.test(tree)) {
      throw new AdoptionConflict('The original file was removed, replaced or moved locally.')
    }
    if ([...selection.values()].some(blocks => !blocks.length)) {
      // A deletion or binary replacement requires the entire original,
      // including its staged version. No overlapping partial adoption.
      const matches = local.equals(file.before) || (!file.binary && !binary(local) && state.normalize &&
        !file.before.includes('\r\n') && canonical(local, true) === file.before.toString())
      const modeChanged = state.mode !== file.mode || (process.platform !== 'win32' &&
        !!(before.mode & 0o100) !== (file.mode === '100755'))
      if (selection.size !== 1 || !matches || file.baseId !== state.oid || modeChanged ||
        !tree.startsWith(file.mode + ' blob ' + file.baseId + '\t')) throw new AdoptionConflict(overlap)
      next = file.after
    } else {
      if (binary(local) || state.binary) throw new AdoptionConflict('A text change cannot be applied to a local binary file.')
      const mapped: DiffBlock[] = []
      for (const [proposal, blocks] of selection) {
        const changes = await mapChanges(repo, proposal, blocks, local, state.normalize)
        for (const change of changes) mapped.push(change)
      }
      mapped.sort((a, b) => a.oldStart - b.oldStart || a.removed.length - b.removed.length)
      if (mapped.some((block, i) => i && intersects(block, mapped[i - 1]))) throw new AdoptionConflict(overlap)
      next = Buffer.from(splice(local.toString(), mapped))
    }
  }
  if (next && local?.equals(next)) throw new AdoptionConflict('These changes are already present locally.')
  const { diff } = await difference(repo, path, local, next, file.mode, file.binary)
  const edit: AdoptionEdit = { path, before, next }
  if (!local) edit.mode = file.mode === '100755' ? 0o755 : 0o644
  return { edit, diff, key: hash(JSON.stringify([path, before.key, state, tree, next && hash(next)])) }
}

function select(choices: Map<string, Choice>, ids: string[]) {
  const files = new Map<string, Selection>()
  const wanted = new Set(ids)
  if (!ids.length || wanted.size !== ids.length || [...ids].some(id => !choices.has(id))) {
    throw new Error('Select available changes in the current comparison.')
  }
  // Always use the main process's ordering, paths and bytes.
  for (const [id, { file, block }] of choices) {
    if (!wanted.has(id)) continue
    const { path } = file
    if (!files.has(path)) files.set(path, new Map())
    const group = files.get(path)!
    if (!group.has(file)) group.set(file, [])
    if (block) group.get(file)!.push(block)
  }
  return files
}

export async function adoptGit(alternatives: Alternative[], request: Adoption, recheck: () => void): Promise<AdoptionReview> {
  if (!Array.isArray(request?.ids) || (request.apply !== undefined && !request.apply)) throw new Error(stale)
  const { comparison, destination, choices } = await snapshot(alternatives)
  const { revision } = comparison
  if (request.revision !== revision) throw new Error(stale)
  const files = select(choices, request.ids)
  const conflicts: string[] = [], edits: AdoptionEdit[] = [], keys: string[] = []
  let diff = ''
  try { validateAdoptionPaths([...files.keys()]) } catch (error) { conflicts.push(message(error)) }
  for (const [path, selection] of files) {
    try {
      const result = await combine(destination, path, selection)
      edits.push(result.edit)
      diff += result.diff
      keys.push(result.key)
    } catch (error) {
      conflicts.push(path + ': ' + message(error))
    }
  }
  const token = conflicts.length ? undefined : hash(JSON.stringify([revision, [...request.ids].sort(), keys, diff]))
  if (request.apply === undefined) {
    recheck()
    return { diff, conflicts, ...(token && { token }) }
  }
  if (!token || token !== request.apply) throw new Error(stale)
  // Check project ownership before requesting the lock and again after Git
  // resolves the index. Keep the final checks and working file writes synchronous.
  recheck()
  await withIndexLock(destination.root, destination.git, async lock => {
    const sources = new Set<Alternative>()
    for (const selection of files.values()) {
      for (const { alternative, path, key } of selection.keys()) {
        if (!sources.has(alternative)) {
          verifyWorktree(alternative.folder, alternative.experiment.checkout)
          sources.add(alternative)
        }
        if (adoptionFile(alternative.folder, path).key !== key) throw new Error(stale)
      }
    }
    destination.assertCurrent()
    recheck()
    lock.assertCurrent()
    applyAdoptionFiles(destination.root, edits)
  })
  return { diff, conflicts, applied: true }
}
