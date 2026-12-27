import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { BuildError, type BuildBackend, type BuildTarget, type VerifiedBuild } from './build-needs'
import runtimeCapabilities from './runtime-capabilities.json'
import { startRuntime } from './runtime-host'

const execute = promisify(execFile)
const registry = 'src/runtime-capabilities.json'
const runtimeEntry = 'src/node-runtime.ts'
const runtimeBundle = 'node-runtime.cjs'
const desktop = 'Graphit'
const executable = 'Graphit.exe'
const targets = [desktop, executable, 'main.cjs', 'preload.cjs', 'renderer.js']
const shared = ['package.json', 'package-lock.json', 'tsconfig.json', 'scripts/build.mjs']
const icon = '../graphit/assets/icon.svg'
const jobs = new Map<string, Promise<void>>()

function checkTarget(target: string) {
  if (!targets.includes(target)) throw new BuildError('No Graphit build recipe is registered for this artifact.')
}

async function checkWorkspace(folder: string, root: string) {
  const workspace = await realpath(folder)
  if (relative(root, await realpath(root)) ||
    (relative(root, workspace) && relative(join(root, '..', 'graphit'), workspace))) {
    throw new BuildError('This project has no registered Graphit build recipe.')
  }
}

async function readCapabilities(root: string): Promise<string[]> {
  const names = JSON.parse(await readFile(join(root, registry), 'utf8'))
  if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !name.trim())) {
    throw new BuildError('The Graphit runtime capability list is invalid.')
  }
  return names
}

function hash(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}

async function files(root: string) {
  const names: string[] = []
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    if (!entry.isFile()) throw new BuildError('A build input or output is not a regular file.')
    names.push(relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
  }
  return names.sort()
}

function fixedInputs(root: string, target: string) {
  const paths = [...shared]
  if (target === desktop || target === executable) {
    paths.push(icon, 'src/index.html')
    if (existsSync(join(root, runtimeEntry))) paths.push(runtimeEntry)
  }
  if (target === executable) paths.push('scripts/package.mjs')
  if (target !== 'renderer.js' && target !== 'preload.cjs') paths.push('src/main.ts', registry)
  if (target !== 'main.cjs' && target !== 'renderer.js') paths.push('src/preload.ts')
  if (target !== 'main.cjs' && target !== 'preload.cjs') paths.push('src/renderer.tsx')
  return paths
}

type Snapshot = { key: string; hashes: Map<string, string>; sourceNames?: string }

// The first build discovers its dependency graph. Capture candidate files before
// it starts, then compare only those that esbuild actually used.
async function snapshot(root: string, target: string, signal: AbortSignal, paths?: string[]): Promise<Snapshot> {
  const required = fixedInputs(root, target)
  // A newly added file can change how an existing import resolves even if
  // every file in the previous dependency graph still has the same digest.
  const full = target === desktop || target === executable
  const names = full || !paths ? await files(join(root, 'src')) : []
  if (!paths) {
    paths = [...new Set([...required, ...names.map(path => 'src/' + path)])].sort()
  } else if (!Array.isArray(paths) || required.some(path => !paths?.includes(path)) ||
    paths.some(path => typeof path !== 'string' || (!required.includes(path) &&
      (!/^(src|node_modules)\//.test(path) || /[\\:]/.test(path) || path.split('/').includes('..'))))) {
    throw new BuildError('Incomplete Graphit build input list.')
  }
  const inputs = await Promise.all(paths.map(async path =>
    [path, hash(await readFile(join(root, path), { signal }))] as const))
  return { key: hash(JSON.stringify([root, target, inputs])), hashes: new Map(inputs),
    sourceNames: full ? hash(JSON.stringify(names)) : undefined }
}

function layout(stage: string, target: string) {
  const app = join(stage, desktop)
  const dist = target === executable ? join(app, 'resources', 'app', 'dist') : join(stage, 'dist')
  return { dist, app, output: target === executable ? app : dist }
}

async function verifyOutputs(root: string, stage: string, target: string, paths: string[], signal: AbortSignal) {
  const { output, dist, app } = layout(stage, target)
  const full = target === desktop || target === executable
  const expected = full
    ? ['main.cjs', 'preload.cjs', 'renderer.js', 'renderer.css', 'index.html', 'icon.svg', 'icon.png']
    : target === 'renderer.js' ? ['renderer.js', 'renderer.css'] : [target]
  const required = new Set(expected.map(path => join(dist, path)))
  const main = join(dist, 'main.cjs')
  const worker = join(dist, runtimeBundle)
  if (full && paths.includes(runtimeEntry)) required.add(worker)
  const capabilities = full || target === 'main.cjs' ? await readCapabilities(root) : []
  let code: string | undefined
  if (target === executable) {
    required.add(join(app, executable))
    required.add(join(app, 'THIRD-PARTY-NOTICES.txt'))
    const source = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    const metadata = JSON.parse(await readFile(join(app, 'resources', 'app', 'package.json'), 'utf8'))
    if (['name', 'productName', 'version', 'main'].some(field =>
      typeof source[field] !== 'string' || metadata[field] !== source[field])) {
      throw new BuildError('The packaged Graphit manifest does not match the source.')
    }
  }
  const hashes = []
  for (const path of await files(output)) {
    // Crashpad may write this log beside Graphit.exe before the replacement
    // confirms startup. files() has already rejected links and special files.
    if (target === executable && path === 'debug.log') continue
    const file = join(output, path)
    if (file === main || file === worker) {
      if (!required.has(file)) throw new BuildError('The Graphit runtime has no matching build input.')
      // Check the header and digest on the very bytes that will run. Never
      // reopen an on-disk script by path after verification.
      const bytes = await readFile(file, { signal })
      const text = bytes.toString('utf8')
      if (!text.startsWith('// Graphit runtime capabilities: ' + JSON.stringify(capabilities) + '\n')) {
        throw new BuildError('The built Graphit runtime capabilities do not match the source registry.')
      }
      if (file === worker) code = text
      hashes.push([path, hash(bytes)])
      required.delete(file)
      continue
    }
    const digest = createHash('sha256')
    const stream = createReadStream(file, { signal })
    for await (const chunk of stream) digest.update(chunk)
    if (stream.bytesRead) required.delete(file)
    hashes.push([path, digest.digest('hex')])
  }
  if (required.size) throw new BuildError('The requested Graphit build is incomplete.')
  const appDist = 'resources/app/dist/'
  const bundle = target === executable
    ? hashes.filter(([path]) => path.startsWith(appDist)).map(([path, digest]) => [path.slice(appDist.length), digest])
    : hashes
  return { capabilities, code, outputs: hash(JSON.stringify(hashes)), bundle: hash(JSON.stringify(bundle)) }
}

type Evidence = { directory: string; inputKey: string; paths: string[]; inputs: string; outputs: string; sourceNames?: string }

async function verified(root: string, cache: string, target: string, signal: AbortSignal) {
  const folder = join(cache, target)
  try {
    const record: Evidence = JSON.parse(await readFile(join(folder, 'verified.json'), 'utf8'))
    if (!/^build-[a-zA-Z0-9]+$/.test(record.directory) || !/^[a-f0-9]{64}$/.test(record.inputKey)) return
    const stage = join(folder, record.directory)
    if (relative(stage, await realpath(stage)) || !Array.isArray(record.paths)) return
    const paths = JSON.parse(await readFile(join(stage, 'inputs.json'), 'utf8'))
    if (JSON.stringify(paths) !== JSON.stringify(record.paths)) return
    const { capabilities, outputs, code } = await verifyOutputs(root, stage, target, record.paths, signal)
    const current = await snapshot(root, target, signal, record.paths)
    if (outputs !== record.outputs || current.key !== record.inputs || current.sourceNames !== record.sourceNames) return
    const proof = hash(JSON.stringify(record))
    return { stage, capabilities, outputs, code, paths: record.paths, inputKey: record.inputKey, proof }
  } catch {
    signal.throwIfAborted()
    // Missing, incomplete, changed or unreadable evidence cannot authorize reuse.
  }
}

async function lookup(root: string, cache: string, target: string, signal: AbortSignal) {
  const candidates = target === executable ? [target] : target === desktop ? [target, executable] : [target, desktop, executable]
  for (const candidate of candidates) {
    const match = await verified(root, cache, candidate, signal)
    if (!match) continue
    const { app, dist } = layout(match.stage, candidate)
    const path = target === executable ? join(app, executable) : target === desktop ? dist : join(dist, target)
    const build: VerifiedBuild = { target, packaged: target === executable, inputKey: match.inputKey, path,
      capabilities: target === desktop || target === executable || target === 'main.cjs' ? match.capabilities : [] }
    return { build, proof: match.proof, code: match.code }
  }
}

async function build(root: string, cache: string, target: string, before: Snapshot, signal: AbortSignal, exclude?: string) {
  const previous = await verified(root, cache, target, signal)
  if (previous && (!exclude || relative(join(previous.stage, desktop, executable), exclude))) return
  let reuse
  if (target === executable) {
    await share(root, cache, desktop, await snapshot(root, desktop, signal), signal)
    reuse = await verified(root, cache, desktop, signal)
    if (!reuse) throw new BuildError('The Graphit desktop could not be verified for packaging.')
  }
  const folder = join(cache, target)
  await mkdir(folder, { recursive: true })
  const stage = await mkdtemp(join(folder, 'build-'))
  const args = [join(root, 'scripts/build.mjs'), '--intermediate', stage, target]
  if (reuse) args.push(reuse.stage)
  await execute(process.execPath, args, {
    cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, signal,
  })
  const paths: string[] = JSON.parse(await readFile(join(stage, 'inputs.json'), 'utf8'))
  const { outputs, bundle } = await verifyOutputs(root, stage, target, paths, signal)
  const after = await snapshot(root, target, signal, paths)
  if (before.sourceNames !== after.sourceNames) throw new BuildError('The Graphit source files changed during the build.')
  if (reuse && (bundle !== reuse.outputs || reuse.paths.some(path => !after.hashes.has(path)))) {
    throw new BuildError('The packaged files do not match the verified Graphit desktop.')
  }
  for (const [path, digest] of after.hashes) {
    // The lockfile pins installed dependencies before compilation. Keep the
    // actual imported files in the evidence as well for subsequent checks.
    if (!path.startsWith('node_modules/') && digest !== before.hashes.get(path)) {
      throw new BuildError('The Graphit build inputs changed. Check the requirement again.')
    }
  }

  // Publish only the pointer. Other runs can keep using their immutable outputs.
  const record: Evidence = { directory: basename(stage), inputKey: before.key, paths, inputs: after.key, outputs,
    sourceNames: after.sourceNames }
  const manifest = join(stage, 'verified.json')
  await writeFile(manifest, JSON.stringify(record), { signal })
  signal.throwIfAborted()
  await rename(manifest, join(folder, 'verified.json'))
}

function waitForJob(job: Promise<void>, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    const done = () => {
      signal.removeEventListener('abort', abort)
      resolve()
    }
    job.then(done, done)
  })
}

// An owner may stop independently of its waiters. Recheck its published
// evidence inside the next job before deciding to invoke the recipe.
async function share(root: string, cache: string, target: string, before: Snapshot, signal: AbortSignal, exclude?: string) {
  const id = join(cache, target)
  while (jobs.has(id)) await waitForJob(jobs.get(id)!, signal)
  signal.throwIfAborted()
  const job = build(root, cache, target, before, signal, exclude)
  jobs.set(id, job)
  try {
    await job
  } finally {
    jobs.delete(id)
  }
}

export type DesktopBuild = { path: string; proof: string }

function buildCache(root: string, userData: string) {
  return join(userData, 'intermediate-builds', hash(root))
}

export async function verifiedDesktop(root: string, userData: string, signal: AbortSignal): Promise<DesktopBuild> {
  signal.throwIfAborted()
  await checkWorkspace(root, root)
  const match = await lookup(root, buildCache(root, userData), executable, signal)
  signal.throwIfAborted()
  if (!match) throw new BuildError('The Graphit desktop package could not be verified.')
  return { path: match.build.path, proof: match.proof }
}

export async function prepareDesktop(root: string, userData: string, signal: AbortSignal): Promise<DesktopBuild> {
  signal.throwIfAborted()
  await checkWorkspace(root, root)
  const before = await snapshot(root, executable, signal)
  // Never relaunch the current executable. If the inputs still match, reuse
  // the compiled desktop but package it in a separate immutable directory.
  await share(root, buildCache(root, userData), executable, before, signal, process.execPath)
  const build = await verifiedDesktop(root, userData, signal)
  if (!relative(process.execPath, build.path)) throw new BuildError('The replacement desktop is the current executable.')
  return build
}

export function desktopBuilds(folder: string, root: string, userData: string): BuildBackend {
  const cache = buildCache(root, userData)
  const pending = new WeakMap<BuildTarget, Snapshot>()
  // A published decision describes a build, but only a fresh local inspection
  // can authorize execution. Pin its evidence even if the cache is rewritten.
  const inspected = new WeakMap<VerifiedBuild, string>()

  async function verifyRuntime(build: VerifiedBuild, required: string[], signal: AbortSignal) {
    signal.throwIfAborted()
    await checkWorkspace(folder, root)
    const match = await lookup(root, cache, desktop, signal)
    signal.throwIfAborted()
    if (!match?.code || inspected.get(build) !== match.proof || !isDeepStrictEqual(build, match.build) ||
      !required.length || required.some(name => !match.build.capabilities.includes(name))) {
      throw new BuildError('The Graphit runtime could not be verified for the requested capabilities.')
    }
    return match.code
  }

  return {
    loaded: capability => runtimeCapabilities.includes(capability),
    async inspect(need, signal) {
      signal.throwIfAborted()
      const target = need.kind === 'runtime' ? desktop : need.target
      checkTarget(target)
      await checkWorkspace(folder, root)
      if (need.kind === 'runtime' && !(await readCapabilities(root)).includes(need.target)) {
        throw new BuildError('The requested capability is missing from the Graphit source registry.')
      }
      const match = await lookup(root, cache, target, signal)
      const packaged = target === executable
      if (match) {
        const verified = match.build
        if (target === desktop && match.code) inspected.set(verified, match.proof)
        return { target: { target, inputKey: verified.inputKey, packaged }, verified }
      }
      const before = await snapshot(root, target, signal)
      const request = { target, inputKey: before.key, packaged }
      pending.set(request, before)
      return { target: request }
    },
    async build(request, signal) {
      signal.throwIfAborted()
      checkTarget(request.target)
      await checkWorkspace(folder, root)
      const before = pending.get(request) ?? await snapshot(root, request.target, signal)
      if (before.key !== request.inputKey) throw new BuildError('The Graphit build inputs changed.')
      await share(root, cache, request.target, before, signal)
    },
    async restart(build, required, signal) {
      const names = [...required]
      const code = await verifyRuntime(build, names, signal)
      const runtime = await startRuntime(code, signal)
      try {
        await verifyRuntime(build, names, signal)
        if (!names.every(name => runtime.loaded(name))) {
          throw new BuildError('The replacement Graphit runtime lacks a required capability.')
        }
        return runtime
      } catch (error) {
        runtime.close()
        throw error
      }
    },
  }
}
