import { lstat } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { prototypeRulesPath } from './codex'
import { openResultSource } from './result-source'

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

// Only fixed local instruction names reach the guarded text preview. Never
// resolve links from the document itself or pass its contents to a turn.
async function readRule(root: string, name: string) {
  const path = join(root, name)
  const source = await openResultSource(root, name).catch(() => null)
  if (!source) throw new Error('Could not read project rules at ' + path)
  return { path, text: source.text }
}

export async function projectRules(folder: string, sourceRoot: string) {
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
  const shared = prototypeRulesPath(folder, sourceRoot)
  if (shared) {
    // Keep the sibling directory within the checked path so a junction
    // cannot redirect the shared instruction read.
    const parent = dirname(sourceRoot)
    const rule = await readRule(parent, relative(parent, shared))
    if (!rule.text.trim()) throw new Error('Empty Graphit instructions at ' + shared)
    rules.push(rule)
  }
  return rules
}
