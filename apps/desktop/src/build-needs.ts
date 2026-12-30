import { checkChildNeeds, reviewedChildNeeds, type ChildNeed } from './child-needs'
import type { Graph, Step } from './shared'

type OutputNeed = Exclude<ChildNeed, { kind: 'source' }>
export type BuildTarget = { target: string; inputKey: string; packaged: boolean }
export type VerifiedBuild = BuildTarget & { path: string; capabilities: string[] }
export type NodeRuntime = {
  loaded: (capability: string) => boolean
  runNode: typeof import('./codex').runNode
  close: () => void
}
export type BuildBackend = {
  loaded: (capability: string) => boolean
  inspect: (need: OutputNeed, signal: AbortSignal) => Promise<{ target: BuildTarget; verified?: VerifiedBuild }>
  build: (target: BuildTarget, signal: AbortSignal) => Promise<void>
  restart?: (build: VerifiedBuild, required: string[], signal: AbortSignal) => Promise<NodeRuntime>
}

// Only explicit, user-facing diagnostics can be shared with the canvas and agents.
export class BuildError extends Error {}

type Request = { childId: string; need: ChildNeed }
export type BuildDecision = Request & {
  state: 'declared' | 'waiting' | 'build' | 'building' | 'anticipated' | 'confirmed' | 'restarting' | 'satisfied' | 'failed'
  reason: string
  build?: VerifiedBuild
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0')
}

function validTarget(value: BuildTarget) {
  return text(value?.target) && text(value.inputKey) && typeof value.packaged === 'boolean'
}

export function validVerifiedBuild(value: unknown): value is VerifiedBuild {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
  const build = value as VerifiedBuild
  return validTarget(build) && text(build.path) && Array.isArray(build.capabilities) &&
    build.capabilities.every(text) && Object.keys(build).length === 5
}

function key({ target, inputKey, packaged }: BuildTarget) {
  return JSON.stringify([target, inputKey, packaged])
}

function runtimeKey(build: VerifiedBuild) {
  return JSON.stringify([build.target, build.inputKey, build.packaged, build.path])
}

type Check = Omit<BuildDecision, keyof Request> & { target?: BuildTarget }
type Job = { result: Promise<void>; finished?: number }
type Batch = { checks: AbortController; builds: Promise<void>[] }
type Restart = { result: Promise<NodeRuntime>; runtime?: NodeRuntime }
const loaded: Check = { state: 'satisfied', reason: 'The running app already has this capability. No restart needed.' }
const sourceOnly: Check = { state: 'satisfied', reason: 'Only source is required. No build needed.' }
const projectNeed: Check = { state: 'declared', reason: 'The consuming task must verify this project requirement.' }

export function declaredNeed(childId: string, need: ChildNeed): BuildDecision {
  return { childId, need, ...(need.kind === 'source' ? sourceOnly : projectNeed) }
}

function failure(error: unknown, reason: string): Check {
  return { state: 'failed', reason: error instanceof BuildError && text(error.message) ? error.message : reason }
}

export class BuildNeeds {
  private readonly requests: Request[]
  private readonly decisions = new Map<Request, BuildDecision>()
  private readonly jobs = new Map<string, Job>()
  private readonly restarts = new Map<string, Restart>()
  private readonly selected = new Map<string, NodeRuntime>()
  private generation = 0

  constructor(
    graph: Graph, pending: Step[], private readonly completed: Pick<ReadonlySet<string>, 'has'>,
    private readonly signal: AbortSignal, private readonly backend?: BuildBackend,
    private readonly publish?: (decisions: BuildDecision[]) => void,
  ) {
    checkChildNeeds(graph)
    this.requests = pending.flatMap(({ id }) => reviewedChildNeeds(graph, id).map(need => ({ childId: id, need })))
  }

  private producersReady(need: ChildNeed) {
    return need.producerIds.every(id => this.completed.has(id))
  }

  private async inspect(need: ChildNeed, expected?: BuildTarget,
    { replacement = false, signal = this.signal } = {}): Promise<Check> {
    if (need.kind === 'source') return sourceOnly
    const { backend } = this
    if (!backend) return projectNeed
    const pending = !this.producersReady(need)
    try {
      if (need.kind === 'runtime' && !replacement) {
        if (backend.loaded(need.target)) return loaded
        if (pending) return {
          state: 'anticipated', reason: 'This capability is missing. A restart is expected after the producers finish.',
        }
      }
      const { target, verified } = await backend.inspect(need, signal)
      signal.throwIfAborted()
      if (need.kind === 'runtime' && !replacement && backend.loaded(need.target)) return loaded
      if (!validTarget(target)) return { state: 'failed', reason: 'The build target could not be identified.' }
      if (expected && key(target) !== key(expected)) {
        return { state: 'failed', reason: 'The target or its inputs changed during the build.' }
      }
      if (validVerifiedBuild(verified) && key(verified) === key(target) &&
        (need.kind === 'artifact' || verified.capabilities.includes(need.target))) {
        if (pending) return {
          state: 'waiting', reason: 'The verified artifact will be checked again when the producers finish.', build: verified,
        }
        return need.kind === 'runtime'
          ? { state: 'confirmed', reason: 'A verified replacement provides this capability. A restart is required.', build: verified }
          : { state: 'satisfied', reason: 'The verified artifact matches the current inputs.', build: verified }
      }
      if (expected) return { state: 'failed', reason: 'The build could not be verified for this requirement.' }
      return { state: 'build', target, reason: pending
        ? 'No matching artifact is available. The build is waiting for the producers.'
        : 'No verified build provides this requirement for the current inputs.' }
    } catch (error) {
      if (pending && need.kind === 'artifact') {
        return { state: 'waiting', reason: 'The artifact will be checked when the producers finish.' }
      }
      return failure(error, 'Unable to verify the requested build.')
    }
  }

  private checkLive(need: ChildNeed, check: Check): Check {
    if (need.kind !== 'runtime' || !this.backend) return check
    try {
      if (this.backend.loaded(need.target)) return loaded
      if (check.state === 'satisfied') {
        if (this.producersReady(need)) {
          return { state: 'failed', reason: 'The capability became unavailable during verification. Resume to check again.' }
        }
        return { state: 'anticipated', reason: 'The running app no longer provides this capability.' }
      }
      return check
    } catch (error) {
      return failure(error, 'Unable to check the running app.')
    }
  }

  private record(request: Request, { state, reason, build }: Check) {
    this.decisions.set(request, { ...request, state, reason, ...(build && { build }) })
  }

  private emit() {
    if (this.signal.aborted || !this.decisions.size) return
    try {
      this.publish?.(structuredClone([...this.decisions.values()]))
    } catch {
      throw new BuildError('Unable to save and publish the build decisions.')
    }
  }

  async start() {
    if (this.signal.aborted) return
    const checks = await Promise.all(this.requests.map(({ need }) => this.inspect(need)))
    if (this.signal.aborted) return
    this.requests.forEach((request, i) => this.record(request, this.checkLive(request.need, checks[i])))
    this.emit()
  }

  // A slow inspection can report a miss after a sibling already finished the
  // build. Share that job too. Later checks may rebuild a deleted output, but
  // a failed attempt is shared for these inputs until the run is retried.
  private async build(target: BuildTarget, inspectedAt: number) {
    const id = key(target)
    const existing = this.jobs.get(id)
    if (existing && (existing.finished === undefined || existing.finished > inspectedAt)) return existing.result
    const job: Job = { result: Promise.resolve().then(() => {
      this.signal.throwIfAborted()
      return this.backend!.build(target, this.signal)
    }) }
    this.jobs.set(id, job)
    await job.result
    job.finished = ++this.generation
  }

  private async prepare(request: Request, batch: Batch): Promise<Check> {
    const { need } = request
    const signal = AbortSignal.any([this.signal, batch.checks.signal])
    const inspectedAt = this.generation
    const check = await this.inspect(need, undefined, { signal })
    if (!check.target || !this.producersReady(need) || signal.aborted) return check
    this.record(request, { state: 'building', reason: 'Building and verifying the requested target.' })
    try {
      this.emit()
    } catch (error) {
      // Stop this child's inspections before they can schedule more work.
      // Drain only builds already requested, which other branches may share.
      batch.checks.abort()
      await Promise.allSettled(batch.builds)
      throw error
    }
    if (signal.aborted) return check
    try {
      const build = this.build(check.target, inspectedAt)
      batch.builds.push(build)
      await build
    } catch (error) {
      return failure(error, 'The requested build failed.')
    }
    if (signal.aborted) return check
    return this.inspect(need, check.target, { signal })
  }

  private async verify(requests: Request[]) {
    const batch: Batch = { checks: new AbortController(), builds: [] }
    const checks = await Promise.all(requests.map(request => this.prepare(request, batch)))
    if (this.signal.aborted) return
    // Another build may have displaced a capability. Prepare its replacement
    // before the final verification pass, which can also catch stale artifacts.
    if (requests.filter(({ need }) => need.kind !== 'source').length > 1) {
      await Promise.all(requests.map(async (request, i) => {
        if (request.need.kind === 'runtime' && checks[i].state === 'satisfied') {
          checks[i] = await this.prepare(request, batch)
        }
      }))
      if (this.signal.aborted) return
      await Promise.all(requests.map(async ({ need }, i) => {
        const { build } = checks[i]
        if (build) checks[i] = await this.inspect(need, build)
      }))
      if (this.signal.aborted) return
    }
    return checks
  }

  private block(requests: Request[], error: unknown): false {
    if (this.signal.aborted) return false
    const failed = failure(error, 'The replacement runtime could not be started or verified. Resume to try again.')
    for (const request of requests) {
      if (request.need.kind === 'runtime' || this.decisions.get(request)?.state === 'building') this.record(request, failed)
    }
    this.emit()
    return false
  }

  // A child must run on one runtime providing its entire set of capabilities.
  // Share the launch by immutable output, but verify every consumer separately.
  private async handoff(requests: Request[], build: VerifiedBuild) {
    const required = [...new Set(requests.flatMap(({ need }) => need.kind === 'runtime' ? [need.target] : []))]
    const id = runtimeKey(build)
    const confirmed = requests.filter(request => this.decisions.get(request)?.state === 'confirmed')
    let job = this.restarts.get(id)
    const stillNeeded = () => {
      this.emit()
      this.signal.throwIfAborted()
      if (!required.every(name => this.backend!.loaded(name))) return true
      for (const request of requests) if (request.need.kind === 'runtime') this.record(request, loaded)
      return false
    }
    if (!job?.runtime && !stillNeeded()) return
    if (!required.every(name => build.capabilities.includes(name)) ||
      confirmed.some(request => runtimeKey(this.decisions.get(request)!.build!) !== id)) {
      throw new BuildError('No single verified replacement provides all required capabilities.')
    }
    if (!job?.runtime) {
      for (const request of confirmed) {
        this.record(request, { state: 'restarting', reason: 'Starting the verified replacement runtime.', build })
      }
      if (!stillNeeded()) return
    }
    if (!job) {
      const launch = async () => this.backend!.restart!(build, required, this.signal)
      job = { result: launch() }
      this.restarts.set(id, job)
    }
    const runtime = await job.result
    job.runtime = runtime
    this.signal.throwIfAborted()

    // Inputs and artifacts may have changed while the replacement started.
    const checks = await Promise.all(requests.map(async request => {
      const expected = this.decisions.get(request)?.build
      if (expected) return this.inspect(request.need, expected, { replacement: true })
    }))
    this.signal.throwIfAborted()
    requests.forEach((request, i) => {
      if (request.need.kind === 'artifact' && checks[i]) this.record(request, checks[i])
    })
    if (checks.some((check, i) => {
      if (!check) return false
      if (requests[i].need.kind === 'artifact') return check.state !== 'satisfied'
      const { build } = check
      return !build || runtimeKey(build) !== id || !required.every(name => build.capabilities.includes(name))
    })) throw new BuildError('The required build could not be verified after the restart.')
    if (!required.every(name => runtime.loaded(name))) {
      throw new BuildError('The replacement runtime does not provide all required capabilities.')
    }
    for (const request of requests) {
      if (request.need.kind === 'runtime') {
        this.record(request, { state: 'satisfied', reason: 'The replacement runtime provides this capability.' })
      }
    }
    return runtime
  }

  async ready(childId: string) {
    if (this.signal.aborted) return false
    const requests = this.requests.filter(request => request.childId === childId)
    if (!requests.length) return true
    // A project declaration is context for the task. Only an explicit backend
    // can verify it before dispatch or supply a replacement runtime.
    if (!this.backend) return requests.every(request => this.producersReady(request.need))
    this.selected.delete(childId)
    try {
      const checks = await this.verify(requests)
      if (!checks || this.signal.aborted) return false
      requests.forEach((request, i) => this.record(request, this.checkLive(request.need, checks[i])))
      const decisions = requests.map(request => this.decisions.get(request)!)
      const replacement = decisions.find(d => d.state === 'confirmed')?.build
      const ready = decisions.every(d => this.producersReady(d.need) &&
        (d.state === 'satisfied' || d.state === 'confirmed'))
      const runtime = ready && replacement && this.backend?.restart
        ? await this.handoff(requests, replacement) : undefined
      this.emit()
      if (this.signal.aborted || !ready || requests.some(request => this.decisions.get(request)?.state !== 'satisfied')) {
        return false
      }
      if (runtime) this.selected.set(childId, runtime)
      return true
    } catch (error) {
      if (!this.backend?.restart || !requests.some(request => request.need.kind === 'runtime')) throw error
      return this.block(requests, error)
    }
  }

  // Check synchronously at the dispatch boundary.
  // Undefined selects the built-in runner. False leaves the checkpoint untouched.
  admit(childId: string): NodeRuntime | undefined | false {
    const requests = this.requests.filter(request => request.childId === childId)
    if (this.signal.aborted || requests.some(request => !this.producersReady(request.need))) return false
    if (!this.backend) return
    if (requests.some(request => this.decisions.get(request)?.state !== 'satisfied')) return false
    const runtime = this.selected.get(childId)
    try {
      for (const { need } of requests) {
        if (need.kind === 'runtime' && !(runtime ?? this.backend)?.loaded(need.target)) {
          throw new BuildError('The runtime lost a required capability. Resume to check again.')
        }
      }
      return runtime
    } catch (error) {
      return this.block(requests, error)
    }
  }

  // The runner disposes only after all in-flight nodes have settled.
  dispose() {
    this.selected.clear()
    for (const { runtime } of this.restarts.values()) {
      try { runtime?.close() } catch { /* Do not lose checkpoints on teardown. */ }
    }
    this.restarts.clear()
  }
}
