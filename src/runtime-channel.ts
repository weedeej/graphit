import type { MessagePort } from 'node:worker_threads'
import type { Live, NodeOptions, runNode } from './codex'

export type NodeResult = Awaited<ReturnType<typeof runNode>>
type Options = Pick<Live, 'step' | 'writeScope' | 'developerSteering'>
export type Hooks = Omit<Live, keyof Options | 'call' | 'respond' | 'onSteer'>
  & Pick<NodeOptions, 'onActivity' | 'resolveProvider' | 'onUsage'>
  & { register?: () => void }

export type Probe = { type: 'capabilities'; hostTools: string[] }

// A worker can block on only one synchronous host call per turn. Stop must
// wake it even when the host has already released this turn's message port.
export enum Gate { Waiting, Replied, Stopped }

export type Job = {
  type: 'run'
  port: MessagePort
  gate: Int32Array
  cwd: string
  prompt: string
  settings: NodeOptions['settings']
  fallbackEffort?: NodeOptions['fallbackEffort']
  options: Options
  hooks: string[]
  canCall: boolean
}

type Request = { type: 'respond'; method: string; params: Record<string, unknown> }
  | { type: 'call'; tool: string; args: unknown }
  | { type: 'steer'; text: string }
type Reply = { type: 'reply'; id: number; value?: unknown; error?: string }

export type ToWorker = Reply | { type: 'stop' } | (Extract<Request, { type: 'steer' }> & { id: number })
export type ToHost = Reply | { type: 'withdraw'; id: number }
  | (Exclude<Request, { type: 'steer' }> & { id: number })
  | { type: 'sync'; hook: string; args: unknown[]; reply: MessagePort }
  | { type: 'done'; result: NodeResult } | { type: 'failed'; error: string }

export function message(error: unknown) {
  return error instanceof Error ? error.message : 'The runtime request failed.'
}

// One ordered channel per invocation. Approval withdrawals and steering replies
// must reach the host before the terminal checkpoint for the same turn.
export class Calls {
  private next = 0
  private closed = false
  private readonly pending = new Map<number, (reply: Reply) => void>()

  constructor(private readonly port: MessagePort) {}

  request(request: Request, signal?: AbortSignal) {
    return new Promise<unknown>((resolve, reject) => {
      signal?.throwIfAborted()
      if (this.closed) throw new Error('This turn is no longer running.')
      const id = ++this.next
      const withdraw = () => {
        this.pending.delete(id)
        this.port.postMessage({ type: 'withdraw', id })
        reject(signal?.reason)
      }
      this.port.postMessage({ ...request, id })
      signal?.addEventListener('abort', withdraw, { once: true })
      this.pending.set(id, ({ error, value }) => {
        signal?.removeEventListener('abort', withdraw)
        if (error !== undefined) reject(new Error(error))
        else resolve(value)
      })
    })
  }

  receive(reply: Reply) {
    this.pending.get(reply.id)?.(reply)
    this.pending.delete(reply.id)
  }

  async answer(id: number, call: () => Promise<unknown>) {
    try {
      const value = await call()
      this.port.postMessage({ type: 'reply', id, value })
    } catch (error) {
      this.port.postMessage({ type: 'reply', id, error: message(error) })
    }
  }

  close() {
    this.closed = true
    for (const id of this.pending.keys()) this.receive({ type: 'reply', id, error: 'This turn is no longer running.' })
    this.port.close()
  }
}
