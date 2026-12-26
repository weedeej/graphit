import { relative } from 'node:path'
import { checkWritePath, resolveWriteScope, scopesOverlap } from './write-scope'

// Canvases and Quick Chat share the main process. Reserve whole sets of
// declared paths together so no task holds one path while waiting for another.
const active = new Set<string[]>()
const waiting = new Set<() => void>()

function waitForRelease(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    function wake() {
      waiting.delete(wake)
      signal.removeEventListener('abort', wake)
      resolve()
    }
    waiting.add(wake)
    signal.addEventListener('abort', wake, { once: true })
  })
}

export async function reserveWrites(workspace: string, declared: string[] | undefined, signal: AbortSignal, withinWorkspace = false) {
  signal.throwIfAborted()
  const paths = resolveWriteScope(workspace, declared, withinWorkspace)
  if (paths?.length) {
    while ([...active].some(other => scopesOverlap(paths, other))) {
      await waitForRelease(signal)
      signal.throwIfAborted()
    }
    active.add(paths)
  }

  let violation: unknown
  return {
    paths,
    get failed() { return !!violation },
    check(path?: string) {
      if (!paths) return
      if (violation) throw violation
      try {
        // A queued or running task's path may now traverse a different link.
        const current = resolveWriteScope(workspace, declared, withinWorkspace)
        if (!current || paths.length !== current.length || paths.some((p, i) => relative(p, current[i]))) {
          throw new Error('The declared write scope now resolves to a different location.')
        }
        if (path !== undefined) checkWritePath(workspace, paths, path)
      } catch (error) {
        violation = error
        throw error
      }
    },
    release() {
      if (paths && active.delete(paths)) for (const wake of waiting) wake()
    },
  }
}
