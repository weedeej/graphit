type Kind = { move_path?: string | null; movePath?: string | null }
type Change = { path: string; kind?: Kind }
type Item = { id: string; type: string; status?: string; changes?: Change[] }
type Patch = {
  threadId: string
  itemId: string
  changes?: Change[]
  fileChanges?: Record<string, Kind>
  item?: Item
  turn?: { items?: Item[] }
}

// One Graphit turn owns the dedicated server's root and worker threads.
// Their item IDs can collide. Keep proposed paths until Codex reports the result.
export class PatchScope {
  private readonly pending = new Map<string, Change[]>()
  error?: Error

  constructor(private readonly checkWrite: (path: string, threadId: string) => void) {}

  clear() {
    this.pending.clear()
    this.error = undefined
  }

  private check(threadId: string, changes?: Change[]) {
    if (!changes) return
    try {
      for (const { path, kind } of changes) {
        if (typeof path === 'string') this.checkWrite(path, threadId)
        const destination = kind?.move_path ?? kind?.movePath
        if (typeof destination === 'string') this.checkWrite(destination, threadId)
      }
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause))
      this.error ??= error
      return error
    }
  }

  approval({ threadId, itemId, changes, fileChanges }: Patch) {
    if (fileChanges) {
      // Legacy applyPatchApproval reports a map keyed by the source path.
      return { error: this.check(threadId, Object.entries(fileChanges).map(([path, kind]) => ({ path, kind }))) }
    }
    const key = JSON.stringify([threadId, itemId])
    if (changes?.length) this.pending.set(key, changes)
    const patch = this.pending.get(key)
    return { changes: patch, error: this.check(threadId, patch) }
  }

  observe(method: string, { threadId, itemId, item, changes, turn }: Patch) {
    if (method === 'item/fileChange/patchUpdated' && changes?.length) {
      this.pending.set(JSON.stringify([threadId, itemId]), changes)
    } else if (method === 'item/started' && item?.type === 'fileChange' && item.changes?.length) {
      this.pending.set(JSON.stringify([threadId, item.id]), item.changes)
    } else if (method === 'item/completed' && item) {
      this.completed(threadId, item)
    } else if (method === 'turn/completed' && turn?.items) {
      for (const entry of turn.items) this.completed(threadId, entry)
    }
  }

  private completed(threadId: string, item: Item) {
    if (item.type !== 'fileChange') return
    const key = JSON.stringify([threadId, item.id])
    if (!item.status || item.status === 'completed') {
      this.check(threadId, item.changes?.length ? item.changes : this.pending.get(key))
    }
    this.pending.delete(key)
  }
}
