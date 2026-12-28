import { ExternalTargetError } from './external-targets'
import type { RunState } from './run-state'
import { runView } from './run-view'
import type { CanvasDoc, Progress } from './shared'

type Change =
  | { kind: 'run-started' | 'run-stopping' | 'build-decisions' }
  | { kind: 'run-ended'; status: RunState['status'] }
  | { kind: 'progress'; nodeId: string; status: Progress['status'] }
  | { kind: 'usage'; nodeId: string; attemptId: string; status: Progress['status'] }
  | { kind: 'activity'; nodeId: string; entryId: string }
  | { kind: 'prompt'; nodeId: string; attemptId: string; requestId: number; pending: boolean }

type RunEvent = Change & { revision: number }
type Snapshot = ReturnType<typeof runView> & { revision: number }
type WaitOptions = { afterRevision?: number; timeoutMs?: number; signal: AbortSignal }

// Retain only the current dispatch's change identifiers in memory. The canvas
// owns the content, including replacements of streaming activity and usage.
export class RunFollow {
  private revision = 0
  private readonly events = new Map<string | number, RunEvent>()
  private readonly listeners = new Set<() => void>()
  private ended: boolean

  constructor(private readonly canvas: CanvasDoc, private readonly live: () => Parameters<typeof runView>[1]) {
    this.ended = canvas.run?.status !== 'running'
    if (!this.ended) this.publish({ kind: 'run-started' })
  }

  publish(change: Change) {
    if (this.ended) return
    const revision = ++this.revision
    const key = change.kind === 'activity' ? JSON.stringify([change.kind, change.nodeId, change.entryId])
      : change.kind === 'usage' ? JSON.stringify([change.kind, change.attemptId]) : revision
    // Move updated entries to the end, preserving revision order for reconnects.
    this.events.delete(key)
    this.events.set(key, { ...change, revision })
    this.ended = change.kind === 'run-ended'
    // Stop can publish several checkpoint changes while cancelling requests.
    // Deliver those together with the final status after the worker settles.
    if (this.ended || this.canvas.run?.status === 'running') {
      for (const notify of this.listeners) notify()
    }
  }

  read(): Snapshot {
    if (this.ended && this.canvas.run?.status === 'running') {
      throw new ExternalTargetError('The final state could not be saved.')
    }
    const live = this.live()
    const view = runView(this.canvas, live)
    // The runner holds the canvas until run-ended, even if Stop has already
    // saved the final checkpoint. Requests are withdrawn as soon as Stop begins.
    if (!this.ended) {
      view.status = 'running'
      view.terminal = false
      view.stopping = live.stopping
      if (live.stopping) view.requests = []
    }
    return structuredClone({ ...view, revision: this.revision })
  }

  async wait({ afterRevision, timeoutMs, signal }: WaitOptions): Promise<Snapshot & { events: RunEvent[] }> {
    signal.throwIfAborted()
    const cursor = afterRevision ?? this.revision
    // Restored dispatches are already terminal and have no in-memory events.
    // A cursor from the previous process can still read the saved outcome.
    if (this.revision && cursor > this.revision) throw new ExternalTargetError('Use a revision from this dispatch.')
    const result = () => ({
      ...this.read(),
      events: structuredClone([...this.events.values()].filter(event => event.revision > cursor)),
    })
    if (this.ended || cursor < this.revision || timeoutMs === 0) return result()

    return new Promise((resolve, reject) => {
      const changed = () => {
        if (this.ended || afterRevision !== undefined) finish()
      }
      const finish = () => {
        clearTimeout(timer)
        this.listeners.delete(changed)
        signal.removeEventListener('abort', finish)
        try {
          signal.throwIfAborted()
          // Capture synchronously, before a run-ended observer can retry.
          resolve(result())
        } catch (error) { reject(error) }
      }
      const timer = timeoutMs === undefined ? undefined : setTimeout(finish, timeoutMs)
      signal.addEventListener('abort', finish)
      this.listeners.add(changed)
    })
  }
}
