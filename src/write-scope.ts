import { lstatSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, normalize, parse, relative, sep } from 'node:path'
import { validWriteScope } from './shared'

function contains(root: string, path: string) {
  const tail = relative(root, path)
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep)
}

function literalPath(path: string) {
  if (!validWriteScope([path]) || /[*?\r\n]/.test(path)) return false
  if (sep !== '\\') return !path.includes('\\') && !/^[a-z]:/i.test(path)

  // Reject drive-relative paths, device names, alternate streams and ambiguous Win32 aliases.
  const { root } = parse(path)
  if (root && !/^(?:[a-z]:[\\/]|[\\/]{2}[^.\\/][^\\/]*[\\/][^\\/]+[\\/]?)$/i.test(root)) return false
  return path.slice(root.length).split(/[\\/]/).every(part => part === '.' || part === '..' ||
    !(/[<>:"|\x00-\x1f]|[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)))
}

function resolvePath(workspace: string, path: string) {
  if (!literalPath(path)) throw new Error('Invalid write scope path. Use a literal file or folder path. ' + path)
  try {
    // Windows resolves dot segments before following junctions. On POSIX, walk them in order.
    const value = sep === '\\' ? normalize(path) : path
    const { root } = parse(value)
    const base = root || realpathSync.native(workspace)
    let current = base
    const parts = value.slice(root.length).split(sep).filter(part => part && part !== '.')
    for (const [index, part] of parts.entries()) {
      current = join(current, part)
      // New files and folders need no existing entry. A dangling link, however, must fail.
      const entry = lstatSync(current, { throwIfNoEntry: false })
      if (entry) {
        current = realpathSync.native(current)
        if (index < parts.length - 1 && !(entry.isSymbolicLink() ? statSync(current) : entry).isDirectory()) {
          throw new Error('A parent path is not a folder.')
        }
      }
      if (!root && !contains(base, current)) {
        throw new Error('Use an absolute path for writes outside the project folder.')
      }
    }
    return current
  } catch (error) {
    throw new Error('Could not resolve write scope path ' + path + '. ' + (error as Error).message)
  }
}

export function resolveWriteScope(workspace: string, scope: string[] | undefined, withinWorkspace = false): string[] | undefined {
  if (!validWriteScope(scope)) throw new Error('Invalid write scope. Specify a list of file or folder paths.')
  if (!withinWorkspace) return scope?.map(path => resolvePath(workspace, path))
  // An experiment can narrow its scope, including to no writes, but never
  // expand it into the original checkout or a different experiment.
  const root = realpathSync.native(workspace)
  if (!scope) return [root]
  return scope.map(path => {
    const target = resolvePath(workspace, path)
    if (!contains(root, target)) throw new Error('Write scope outside the experiment worktree. ' + path)
    return target
  })
}

export function scopesOverlap(a: string[] | undefined, b: string[] | undefined): boolean {
  return !!a && !!b && a.some(left => b.some(right => contains(left, right) || contains(right, left)))
}

export function checkWritePath(workspace: string, resolved: string[] | undefined, path: string): void {
  if (resolved === undefined) return
  const target = resolvePath(workspace, path)
  if (!resolved.some(root => contains(root, target))) {
    throw new Error('Path outside the declared write scope. ' + path)
  }
}
