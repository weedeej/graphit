import { checkChildNeeds, reviewedChildNeeds, type ChildNeed } from './child-needs'
import type { Graph, Step } from './shared'

type OutputNeed = Exclude<ChildNeed, { kind: 'source' }>
export type BuildTarget = { target: string; inputKey: string; packaged: boolean }
export type VerifiedBuild = BuildTarget & { path: string; capabilities: string[] }
export type BuildBackend = {
  loaded: (capability: string) => boolean
  inspect: (need: OutputNeed, signal: AbortSignal) => Promise<{ target: BuildTarget; verified?: VerifiedBuild }>
  build: (target: BuildTarget, signal: AbortSignal) => Promise<void>
}

// Only explicit, user-facing diagnostics can be shared with the canvas and agents.
export class BuildError extends Error {}

type Request = { childId: string; need: ChildNeed }
export type BuildDecision = Request & {
  state: 'waiting' | 'build' | 'building' | 'anticipated' | 'confirmed' | 'satisfied' | 'failed'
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

type Check = Omit<BuildDecision, keyof Request> & { target?: BuildTarget }
type Job = { result: Promise<void>; finished?: number }
const loaded: Check = { state: 'satisfied', reason: 'The running app already has this capability. No restart needed.' }

function failure(error: unknown, reason: string): Check {
  return { state: 'failed', reason: error instanceof BuildError && text(error.message) ? error.message : reason }
}

export class BuildNeeds {
  private readonly requests: Request[]
  private readonly decisions = new Map<Request, BuildDecision>()
  private readonly jobs = new Map<string, Job>()
  private generation = 0

  constructor(
    graph: Graph, pending: Step[], private readonly completed: ReadonlySet<string>, private readonly signal: AbortSignal,
    private readonly backend?: BuildBackend, private readonly publish?: (decisions: BuildDecision[]) => void,
  ) {
    checkChildNeeds(graph)
    this.requests = pending.flatMap(({ id }) => reviewedChildNeeds(graph, id).map(need => ({ childId: id, need })))
  }

  private producersReady(need: ChildNeed) {
    return need.producerIds.every(id => this.completed.has(id))
  }

  private async inspect(need: ChildNeed, expected?: BuildTarget): Promise<Check> {
    if (need.kind === 'source') return { state: 'satisfied', reason: 'Only source is required. No build needed.' }
    const { backend, signal } = this
    if (!backend) return { state: 'failed', reason: 'No build provider is available for this workspace.' }
    const pending = !this.producersReady(need)
    try {
      if (need.kind === 'runtime') {
        if (backend.loaded(need.target)) return loaded
        if (pending) return {
          state: 'anticipated', reason: 'This capability is missing. A restart is expected after the producers finish.',
        }
      }
      const { target, verified } = await backend.inspect(need, signal)
      if (need.kind === 'runtime' && backend.loaded(need.target)) return loaded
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
    if (!this.signal.aborted && this.decisions.size) this.publish?.([...this.decisions.values()])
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

  private async prepare(request: Request): Promise<Check> {
    const { need } = request
    const inspectedAt = this.generation
    const check = await this.inspect(need)
    if (!check.target || !this.producersReady(need) || this.signal.aborted) return check
    this.record(request, { state: 'building', reason: 'Building and verifying the requested target.' })
    this.emit()
    if (this.signal.aborted) return check
    try {
      await this.build(check.target, inspectedAt)
    } catch (error) {
      return failure(error, 'The requested build failed.')
    }
    if (this.signal.aborted) return check
    return this.inspect(need, check.target)
  }

  async ready(childId: string) {
    if (this.signal.aborted) return false
    const requests = this.requests.filter(request => request.childId === childId)
    if (!requests.length) return true
    const checks = await Promise.all(requests.map(request => this.prepare(request)))
    if (this.signal.aborted) return false
    // Another build may have displaced a capability. Prepare its replacement
    // before the final verification pass, which can also catch stale artifacts.
    if (requests.filter(({ need }) => need.kind !== 'source').length > 1) {
      await Promise.all(requests.map(async (request, i) => {
        if (request.need.kind === 'runtime' && checks[i].state === 'satisfied') checks[i] = await this.prepare(request)
      }))
      if (this.signal.aborted) return false
      await Promise.all(requests.map(async ({ need }, i) => {
        const { build } = checks[i]
        if (build) checks[i] = await this.inspect(need, build)
      }))
      if (this.signal.aborted) return false
    }
    requests.forEach((request, i) => this.record(request, this.checkLive(request.need, checks[i])))
    this.emit()
    return !this.signal.aborted && requests.every(request =>
      this.producersReady(request.need) && this.decisions.get(request)?.state === 'satisfied')
  }
}
