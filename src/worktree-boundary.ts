import { lstatSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, normalize, parse, relative, sep } from 'node:path'

function contains(root: string, path: string) {
  const tail = relative(root, path)
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep)
}

function literalPath(path: string) {
  if (!path.trim() || /[*?\r\n\0]/.test(path)) return false
  if (sep !== '\\') return !path.includes('\\') && !/^[a-z]:/i.test(path)

  // Reject drive-relative paths, device names, alternate streams and ambiguous Win32 aliases.
  const { root } = parse(path)
  if (root && !/^(?:[a-z]:[\\/]|[\\/]{2}[^.\\/][^\\/]*[\\/][^\\/]+[\\/]?)$/i.test(root)) return false
  return path.slice(root.length).split(/[\\/]/).every(part => part === '.' || part === '..' ||
    !(/[<>:"|\x00-\x1f]|[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)))
}

function resolvePath(worktree: string, path: string) {
  if (!literalPath(path)) throw new Error('Invalid experiment worktree path. ' + path)
  try {
    // Windows resolves dot segments before following junctions. On POSIX, walk them in order.
    const value = sep === '\\' ? normalize(path) : path
    const { root } = parse(value)
    let current = root || worktree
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
      if (!root && !contains(worktree, current)) {
        throw new Error('Path outside the experiment worktree.')
      }
    }
    return current
  } catch (error) {
    throw new Error('Could not resolve experiment worktree path ' + path + '. ' + (error as Error).message)
  }
}

// Pin the checkout across threads and handoffs. A worker cannot turn a
// rejected patch into a successful result by continuing its turn.
export function worktreeBoundary(workspace: string) {
  const root = realpathSync.native(workspace)
  let violation: unknown
  return {
    get failed() { return !!violation },
    check(path?: string) {
      if (violation) throw violation
      try {
        if (relative(root, realpathSync.native(workspace))) {
          throw new Error('The experiment worktree now resolves to a different location.')
        }
        if (path !== undefined && !contains(root, resolvePath(root, path))) {
          throw new Error('Path outside the experiment worktree. ' + path)
        }
      } catch (error) {
        violation = error
        throw error
      }
    },
  }
}
