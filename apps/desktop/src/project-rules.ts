import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { openResultSource } from './result-source'

// The application can supply a local root directly. Distributed builds carry
// only its basename and fingerprint, including workers that run from memory.
export type GraphitSource = string | { name: string; id: string }

export function graphitCheckout(folder: string, source: GraphitSource) {
  if (typeof source === 'string') return source
  const candidates = [resolve(folder), resolve(folder, '../..')]
  if (!relative(resolve(folder, '..', 'graphit-workspace'), folder)) candidates.push(resolve(folder, '..', source.name))
  return candidates.find(path =>
    createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path).digest('hex') === source.id)
}

async function entry(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

// Codex's standard project chain starts at the nearest checkout. Without
// a Git marker only the selected folder's own instructions apply.
async function ruleFolders(folder: string) {
  const folders = []
  for (let current = folder; ; current = dirname(current)) {
    folders.push(current)
    const marker = await entry(join(current, '.git'))
    if (marker?.isFile() || marker?.isDirectory()) return folders.reverse()
    if (marker || current === dirname(current)) return [folder]
  }
}

// Only fixed local instruction names reach the guarded text preview.
// Never resolve links from the document itself.
async function readRule(root: string, name: string) {
  const path = join(root, name)
  const source = await openResultSource(root, name).catch(() => null)
  if (!source) throw new Error('Could not read project rules at ' + path)
  return { path, text: source.text }
}

// Codex discovers the checkout's own instructions. Only Graphit's source
// checkout also uses the optional planning workspace beside it.
export async function sharedGraphitRule(folder: string, sourceRoot: string) {
  if (relative(sourceRoot, folder) && relative(join(sourceRoot, 'apps', 'desktop'), folder)) return
  const parent = dirname(sourceRoot)
  const workspace = join(parent, 'graphit-workspace')
  const directory = await entry(workspace)
  if (!directory) return
  // Reject junctions before looking up the file. Keep the directory in the
  // guarded read as well so the file and its parent are both checked.
  if (!directory.isDirectory()) throw new Error('Could not read project rules at ' + workspace)
  const path = join(workspace, 'AGENTS.md')
  if (!await entry(path)) return
  const rule = await readRule(parent, relative(parent, path))
  if (!rule.text.trim()) throw new Error('Empty Graphit instructions at ' + path)
  return rule
}

export async function projectRules(folder: string, source: GraphitSource) {
  if (/^[\\/]{2}/.test(folder)) throw new Error('Could not read project rules from a network share.')
  const rules = []
  for (const directory of await ruleFolders(folder)) {
    for (const name of ['AGENTS.override.md', 'AGENTS.md']) {
      if (!await entry(join(directory, name))) continue
      const rule = await readRule(directory, name)
      if (rule.text.trim()) rules.push(rule)
      break
    }
  }
  const sourceRoot = graphitCheckout(folder, source)
  const shared = sourceRoot && await sharedGraphitRule(folder, sourceRoot)
  if (shared) rules.push(shared)
  return rules
}
