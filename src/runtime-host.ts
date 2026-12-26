import { once } from 'node:events'
import { MessageChannel, Worker } from 'node:worker_threads'
import type { NodeRuntime } from './build-needs'
import { canvasTools } from './live-canvases'
import capabilities from './runtime-capabilities.json'
import { Calls, Gate, message, type Hooks, type Job, type NodeResult, type Probe, type ToHost } from './runtime-channel'

const unavailable = 'The Graphit node runtime is unavailable.'
class Disconnected extends Error {}

async function invoke(
  worker: Worker, ...[cwd, prompt, signal, respond, options = {}]: Parameters<NodeRuntime['runNode']>
): Promise<NodeResult> {
  signal.throwIfAborted()
  const { onActivity, settings, fallbackEffort, live = {}, resolveProvider, onUsage } = options
  const { port1: host, port2: port } = new MessageChannel()
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const calls = new Calls(host)
  const prompts = new Map<number, AbortController>()
  let unregister: (() => void) | undefined
  let stop: (() => void) | undefined
  const { step, writeScope, developerSteering, call, onSteer, respond: scoped, ...checks } = live
  const hooks: Hooks = {
    ...checks, onActivity, onUsage,
    resolveProvider: resolveProvider && (id => {
      if (id !== settings?.provider) throw new Error('Provider unavailable.')
      return resolveProvider(id)
    }),
    register: onSteer && (() => {
      unregister = onSteer(async text => {
        signal.throwIfAborted()
        await calls.request({ type: 'steer', text })
      })
    }),
  }
  const callbacks = new Map(Object.entries(hooks).filter(([, value]) => typeof value === 'function'))
  const job: Job = { type: 'run', port, gate, cwd, prompt, settings, fallbackEffort,
    options: { step, writeScope, developerSteering }, hooks: [...callbacks.keys()], canCall: !!call }

  try {
    return await new Promise<NodeResult>((resolve, reject) => {
      // Stop cannot depend on a stalled worker acknowledging cancellation.
      stop = () => {
        Atomics.store(gate, 0, Gate.Stopped)
        Atomics.notify(gate, 0)
        host.postMessage({ type: 'stop' })
        reject(signal.reason)
      }
      host.once('close', () => reject(new Disconnected(unavailable)))
      host.on('message', (packet: ToHost) => {
        switch (packet.type) {
          case 'sync': {
            const { reply } = packet
            try {
              signal.throwIfAborted()
              const hook = callbacks.get(packet.hook)
              if (!hook) throw new Error(unavailable)
              const value = Reflect.apply(hook, live, packet.args)
              signal.throwIfAborted()
              reply.postMessage({ value })
            } catch (error) {
              reply.postMessage({ error: message(error) })
            } finally {
              Atomics.compareExchange(gate, 0, Gate.Waiting, Gate.Replied)
              Atomics.notify(gate, 0)
              reply.close()
            }
            break
          }
          case 'respond': {
            const controller = new AbortController()
            prompts.set(packet.id, controller)
            void calls.answer(packet.id, () => {
              signal.throwIfAborted()
              return (scoped ?? respond)(packet.method, packet.params, controller.signal)
            }).finally(() => prompts.delete(packet.id))
            break
          }
          case 'withdraw': prompts.get(packet.id)?.abort(); break
          case 'call':
            void calls.answer(packet.id, () => {
              signal.throwIfAborted()
              // Confirmed steering can change the authorized references during a turn.
              if (!live.call) throw new Error('Canvas tool unavailable for this turn.')
              return live.call(packet.tool, packet.args)
            })
            break
          case 'reply': calls.receive(packet); break
          case 'done': resolve(packet.result); break
          case 'failed': reject(new Error(packet.error)); break
        }
      })
      signal.addEventListener('abort', stop, { once: true })
      worker.postMessage(job, [port])
    })
  } finally {
    if (stop) signal.removeEventListener('abort', stop)
    calls.close()
    for (const prompt of prompts.values()) prompt.abort()
    unregister?.()
    signal.throwIfAborted()
  }
}

export async function startRuntime(code: string, signal: AbortSignal): Promise<NodeRuntime> {
  signal.throwIfAborted()
  // Execute the exact verified bytes. Neither an artifact path nor a header
  // establishes which capabilities the new worker has actually loaded.
  const worker = new Worker(code, { eval: true, execArgv: [], stdout: true, stderr: true })
  worker.stdout.resume()
  worker.stderr.resume()
  const closed = new AbortController()
  let retired = false
  let active = 0
  function close() {
    if (closed.signal.aborted) return
    closed.abort(new Error(unavailable))
    if (!active) void worker.terminate()
  }
  worker.once('error', close)
  worker.once('exit', close)
  try {
    const starting = AbortSignal.any([signal, closed.signal])
    const ready = once(worker, 'message', { signal: starting })
    const hostTools = canvasTools.map(tool => tool.name).filter(name => capabilities.includes(name))
    worker.postMessage({ type: 'capabilities', hostTools } satisfies Probe)
    const [response] = await ready
    starting.throwIfAborted()
    const names: unknown = response?.capabilities
    if (!Array.isArray(names) || !names.every(name => typeof name === 'string' && name.trim())) {
      throw new Error(unavailable)
    }
    return {
      loaded: name => !retired && !closed.signal.aborted && names.includes(name),
      close,
      async runNode(cwd, prompt, stop, respond, options) {
        closed.signal.throwIfAborted()
        if (retired) throw new Error(unavailable)
        active++
        try {
          return await invoke(worker, cwd, prompt, AbortSignal.any([stop, closed.signal]), respond, options)
        } catch (error) {
          // A turn's port may close before the worker exit event. Refuse new
          // admissions immediately, but let other active turns finish.
          if (error instanceof Disconnected) retired = true
          throw error
        } finally {
          active--
          if (!active && (retired || closed.signal.aborted)) void worker.terminate()
        }
      },
    }
  } catch {
    close()
    signal.throwIfAborted()
    throw new Error(unavailable)
  }
}
