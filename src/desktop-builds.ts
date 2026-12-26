import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { BuildError, type BuildBackend, type BuildTarget, type VerifiedBuild } from './build-needs'
import runtimeCapabilities from './runtime-capabilities.json'

const execute = promisify(execFile)
const registry = 'src/runtime-capabilities.json'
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

function fixedInputs(target: string) {
  const paths = [...shared]
  if (target === desktop || target === executable) paths.push(icon, 'src/index.html')
  if (target === executable) paths.push('scripts/package.mjs')
  if (target !== 'renderer.js' && target !== 'preload.cjs') paths.push('src/main.ts', registry)
  if (target !== 'main.cjs' && target !== 'renderer.js') paths.push('src/preload.ts')
  if (target !== 'main.cjs' && target !== 'preload.cjs') paths.push('src/renderer.tsx')
  return paths
}

type Snapshot = { key: string; hashes: Map<string, string> }

// The first build discovers its dependency graph. Capture candidate files before
// it starts, then compare only those that esbuild actually used.
async function snapshot(root: string, target: string, signal: AbortSignal, paths?: string[]): Promise<Snapshot> {
  const required = fixedInputs(target)
  if (!paths) {
    paths = [...new Set([...required, ...(await files(join(root, 'src'))).map(path => 'src/' + path)])].sort()
  } else if (!Array.isArray(paths) || required.some(path => !paths?.includes(path)) ||
    paths.some(path => typeof path !== 'string' || (!required.includes(path) &&
      (!/^(src|node_modules)\//.test(path) || /[\\:]/.test(path) || path.split('/').includes('..'))))) {
    throw new BuildError('Incomplete Graphit build input list.')
  }
  const inputs = await Promise.all(paths.map(async path =>
    [path, hash(await readFile(join(root, path), { signal }))] as const))
  return { key: hash(JSON.stringify([root, target, inputs])), hashes: new Map(inputs) }
}

function layout(stage: string, target: string) {
  const app = join(stage, desktop)
  const dist = target === executable ? join(app, 'resources', 'app', 'dist') : join(stage, 'dist')
  return { dist, app, output: target === executable ? app : dist }
}

async function verifyOutputs(root: string, stage: string, target: string, signal: AbortSignal) {
  const { output, dist, app } = layout(stage, target)
  const full = target === desktop || target === executable
  const expected = full
    ? ['main.cjs', 'preload.cjs', 'renderer.js', 'renderer.css', 'index.html', 'icon.svg', 'icon.png']
    : target === 'renderer.js' ? ['renderer.js', 'renderer.css'] : [target]
  const required = new Set(expected.map(path => join(dist, path)))
  const capabilities = full || target === 'main.cjs' ? await readCapabilities(root) : []
  if (full || target === 'main.cjs') {
    const main = await readFile(join(dist, 'main.cjs'), 'utf8')
    if (!main.startsWith('// Graphit runtime capabilities: ' + JSON.stringify(capabilities) + '\n')) {
      throw new BuildError('The built Graphit runtime capabilities do not match the source registry.')
    }
  }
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
    const file = join(output, path)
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
  return { capabilities, outputs: hash(JSON.stringify(hashes)), bundle: hash(JSON.stringify(bundle)) }
}

type Evidence = { directory: string; inputKey: string; paths: string[]; inputs: string; outputs: string }

async function verified(root: string, cache: string, target: string, signal: AbortSignal) {
  const folder = join(cache, target)
  try {
    const record: Evidence = JSON.parse(await readFile(join(folder, 'verified.json'), 'utf8'))
    if (!/^build-[a-zA-Z0-9]+$/.test(record.directory) || !/^[a-f0-9]{64}$/.test(record.inputKey)) return
    const stage = join(folder, record.directory)
    if (relative(stage, await realpath(stage)) || !Array.isArray(record.paths)) return
    const paths = JSON.parse(await readFile(join(stage, 'inputs.json'), 'utf8'))
    if (JSON.stringify(paths) !== JSON.stringify(record.paths)) return
    const { capabilities, outputs } = await verifyOutputs(root, stage, target, signal)
    if (outputs !== record.outputs || (await snapshot(root, target, signal, record.paths)).key !== record.inputs) return
    return { stage, capabilities, outputs, paths: record.paths, inputKey: record.inputKey }
  } catch {
    signal.throwIfAborted()
    // Missing, incomplete, changed or unreadable evidence cannot authorize reuse.
  }
}

async function lookup(root: string, cache: string, target: string, signal: AbortSignal): Promise<VerifiedBuild | undefined> {
  const candidates = target === executable ? [target] : target === desktop ? [target, executable] : [target, desktop, executable]
  for (const candidate of candidates) {
    const match = await verified(root, cache, candidate, signal)
    if (!match) continue
    const { app, dist } = layout(match.stage, candidate)
    const path = target === executable ? join(app, executable) : target === desktop ? dist : join(dist, target)
    return { target, packaged: target === executable, inputKey: match.inputKey, path,
      capabilities: target === desktop || target === executable || target === 'main.cjs' ? match.capabilities : [] }
  }
}

async function build(root: string, cache: string, target: string, before: Snapshot, signal: AbortSignal) {
  if (await verified(root, cache, target, signal)) return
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
  const { outputs, bundle } = await verifyOutputs(root, stage, target, signal)
  const after = await snapshot(root, target, signal, paths)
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
  const record: Evidence = { directory: basename(stage), inputKey: before.key, paths, inputs: after.key, outputs }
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
async function share(root: string, cache: string, target: string, before: Snapshot, signal: AbortSignal) {
  const id = join(cache, target)
  while (jobs.has(id)) await waitForJob(jobs.get(id)!, signal)
  signal.throwIfAborted()
  const job = build(root, cache, target, before, signal)
  jobs.set(id, job)
  try {
    await job
  } finally {
    jobs.delete(id)
  }
}

export function desktopBuilds(folder: string, root: string, userData: string): BuildBackend {
  const cache = join(userData, 'intermediate-builds', hash(root))
  const pending = new WeakMap<BuildTarget, Snapshot>()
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
      const verified = await lookup(root, cache, target, signal)
      const packaged = target === executable
      if (verified) return { target: { target, inputKey: verified.inputKey, packaged }, verified }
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
  }
}
