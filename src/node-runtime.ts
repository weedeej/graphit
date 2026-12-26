import { MessageChannel, parentPort, receiveMessageOnPort } from 'node:worker_threads'
import { runNode } from './codex'
import { canvasTools, type Steer } from './live-canvases'
import capabilities from './runtime-capabilities.json'
import { Calls, Gate, message, type Hooks, type Job, type Probe, type ToWorker } from './runtime-channel'

async function run({ port, gate, cwd, prompt, settings, fallbackEffort, options, hooks, canCall }: Job) {
  const calls = new Calls(port)
  const controller = new AbortController()
  let steer: Steer | undefined
  port.on('message', (packet: ToWorker) => {
    if (packet.type === 'stop') controller.abort()
    else if (packet.type === 'reply') calls.receive(packet)
    else void calls.answer(packet.id, () => {
      if (!steer) throw new Error('This turn is no longer running.')
      return steer(packet.text)
    })
  })
  port.once('close', () => controller.abort())

  function checkStop() {
    if (Atomics.load(gate, 0) === Gate.Stopped) controller.abort()
    controller.signal.throwIfAborted()
  }

  // Codex checks paths and reads live permissions synchronously. Only this
  // worker waits. User prompts and canvas calls leave its event loop free.
  function sync(hook: string, args: unknown[]) {
    checkStop()
    const { port1, port2 } = new MessageChannel()
    try {
      port.postMessage({ type: 'sync', hook, args, reply: port2 }, [port2])
      Atomics.wait(gate, 0, Gate.Waiting)
      Atomics.compareExchange(gate, 0, Gate.Replied, Gate.Waiting)
      checkStop()
      const reply = receiveMessageOnPort(port1)?.message
      if (!reply || reply.error !== undefined) throw new Error(reply?.error ?? 'The runtime lost its host.')
      return reply.value
    } finally {
      port1.close()
    }
  }

  try {
    checkStop()
    const remote = Object.fromEntries(hooks.map(name => [name, (...args: unknown[]) => sync(name, args)])) as Hooks
    const { onActivity, resolveProvider, onUsage, register, ...checks } = remote
    const result = await runNode(cwd, prompt, controller.signal,
      (method, params, signal) => calls.request({ type: 'respond', method, params }, signal),
      {
        onActivity, settings, fallbackEffort, resolveProvider, onUsage,
        live: {
          ...options, ...checks,
          call: canCall ? (tool, args) => calls.request({ type: 'call', tool, args }) : undefined,
          onSteer: register && (send => {
            steer = send
            register()
            return () => { steer = undefined }
          }),
        },
      })
    port.postMessage({ type: 'done', result })
  } catch (error) {
    port.postMessage({ type: 'failed', error: message(error) })
  } finally {
    calls.close()
  }
}

if (!parentPort || typeof runNode !== 'function') throw new Error('The Graphit node runtime is unavailable.')
const host = parentPort
host.once('message', ({ hostTools }: Probe) => {
  // The desktop authorizes and executes canvas calls. Keep both the probe and
  // Codex's worker-local tool list limited to tools both sides implement.
  const unsupported = new Set<string>(canvasTools.map(tool => tool.name).filter(name => !hostTools.includes(name)))
  canvasTools.splice(0, canvasTools.length, ...canvasTools.filter(tool => !unsupported.has(tool.name)))
  host.on('message', (job: Job) => { void run(job) })
  host.postMessage({ capabilities: capabilities.filter(name => !unsupported.has(name)) })
})
