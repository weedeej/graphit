import { spawn } from 'node:child_process'
import { createHash, verify } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { buffer, json } from 'node:stream/consumers'
import { z } from 'zod'
import { UPDATE_PUBLIC_KEY, updateSignatureMessage } from './update-signature.mjs'

const repository = 'weedeej/graphit'
const releases = '/repos/' + repository + '/releases'
const api = 'https://api.github.com'
const metadata = 'application/vnd.github+json'
const binary = 'application/octet-stream'
const messages = {
  access: 'GitHub releases are unavailable. For private access, install GitHub CLI and sign in with an account that can read Graphit.',
  network: 'Could not reach GitHub. Check your connection and try again.',
  invalid: 'GitHub did not return a valid stable Graphit release with a signed Windows installer.',
  changed: 'The offered update has changed. Check for updates again.',
  verification: 'The Graphit installer failed verification. Check for updates again.',
  storage: 'Could not use the Graphit update cache. Check disk space and permissions.',
  busy: 'An update check or download is already in progress.',
}

export class UpdateError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code])
    this.name = 'UpdateError'
  }
}

export type UpdateStatus = { currentVersion: string; availableVersion?: string }
type Dependencies = {
  fetch: typeof fetch
  gh: (endpoint: string, accept: string) => AsyncIterable<Uint8Array>
  publicKey: string
}

// Leave authentication to GitHub CLI. Never resolve executables from the working directory or PATH.
async function* githubCLI(endpoint: string, accept: string) {
  const folder = process.env.ProgramFiles
  if (process.platform !== 'win32' || !folder || !/^[a-z]:[\\/]/i.test(folder)) throw new UpdateError('access')
  const exe = join(folder, 'GitHub CLI', 'gh.exe')
  // Use the signed-in user's local CLI configuration, never a project token or custom CLI host.
  const { SystemRoot, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP } = process.env
  const child = spawn(exe, ['api', '--hostname', 'github.com', endpoint, '-H', 'Accept: ' + accept], {
    cwd: dirname(exe), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { SystemRoot, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP,
      GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' },
  })
  const succeeded = new Promise<boolean>(resolve => {
    child.once('error', () => resolve(false))
    child.once('close', code => resolve(code === 0))
  })
  try {
    yield* child.stdout
    if (!await succeeded) throw new UpdateError('access')
  } finally {
    if (child.exitCode === null) child.kill()
  }
}

const stableRelease = z.object({
  tag_name: z.string().startsWith('v'), draft: z.literal(false), prerelease: z.literal(false),
  assets: z.array(z.looseObject({ name: z.string() })),
})
const releaseAsset = z.object({
  id: z.int().positive(), name: z.string(), state: z.literal('uploaded'),
  url: z.string(), browser_download_url: z.string(),
  size: z.int().positive().lt(2 ** 31), // GitHub release assets must be smaller than 2 GiB.
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
})
type Asset = z.infer<typeof releaseAsset>
type Offer = { version: string; installer: Asset; signature: Asset; privateAccess: boolean }

function parts(version: string) {
  const numbers = version.split('.').map(Number)
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) || !numbers.every(Number.isSafeInteger))
    throw new UpdateError('invalid')
  return numbers
}

async function latest(currentVersion: string, deps: Dependencies): Promise<Offer | undefined> {
  const endpoint = releases + '/latest'
  const response = await deps.fetch(api + endpoint, { headers: { Accept: metadata }, redirect: 'error' })
  const privateAccess = [401, 403, 404].includes(response.status)
  if (response.status !== 200) {
    await response.body?.cancel()
    if (!privateAccess) throw new UpdateError('network')
  }
  const data = privateAccess
    ? await json(deps.gh(endpoint, metadata)).catch(() => { throw new UpdateError('access') })
    : await response.json().catch(() => { throw new UpdateError('invalid') })
  const result = stableRelease.safeParse(data)
  if (!result.success) throw new UpdateError('invalid')
  const version = result.data.tag_name.slice(1)
  const current = parts(currentVersion)
  const next = parts(version)
  const difference = next.findIndex((n, i) => n !== current[i])
  if (difference === -1 || next[difference] < current[difference]) return

  const assetFor = (name: string) => {
    const candidates = result.data.assets.filter(asset => asset.name === name)
    const parsed = releaseAsset.safeParse(candidates[0])
    if (candidates.length !== 1 || !parsed.success) throw new UpdateError('invalid')
    const asset = parsed.data
    if (asset.url !== api + releases + '/assets/' + asset.id ||
        asset.browser_download_url !== 'https://github.com/' + repository + '/releases/download/v' + version + '/' + name)
      throw new UpdateError('invalid')
    return asset
  }
  const installer = assetFor('Graphit-Setup-' + version + '.exe')
  const signature = assetFor(installer.name + '.sig')
  if (signature.size !== 64 || installer.id === signature.id) throw new UpdateError('invalid')
  return { version, installer, signature, privateAccess }
}

async function* payload(asset: Asset, privateAccess: boolean, deps: Dependencies): AsyncGenerator<Uint8Array> {
  try {
    const endpoint = releases + '/assets/' + asset.id
    if (privateAccess) {
      yield* deps.gh(endpoint, binary)
      return
    }
    let response = await deps.fetch(api + endpoint, { headers: { Accept: binary }, redirect: 'manual' })
    if (response.status === 302) {
      await response.body?.cancel()
      const location = URL.parse(response.headers.get('location') ?? '')
      if (location?.protocol !== 'https:' || location.host !== 'release-assets.githubusercontent.com' ||
          location.username || location.password)
        throw new UpdateError('invalid')
      response = await deps.fetch(location.href, { redirect: 'error' })
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel()
      throw new UpdateError('network')
    }
    const reader = response.body.getReader()
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        yield chunk.value
      }
    } finally {
      await reader.cancel()
    }
  } catch (error) {
    if (error instanceof UpdateError) throw error
    throw new UpdateError('network')
  }
}

async function* sizedPayload(asset: Asset, privateAccess: boolean, deps: Dependencies) {
  let size = 0
  for await (const chunk of payload(asset, privateAccess, deps)) {
    size += chunk.byteLength
    if (size > asset.size) throw new UpdateError('verification')
    yield chunk
  }
  if (size !== asset.size) throw new UpdateError('verification')
}

async function verifyOffer({ installer, signature, privateAccess }: Offer, deps: Dependencies) {
  const bytes = await buffer(sizedPayload(signature, privateAccess, deps))
  const message = updateSignatureMessage(installer.name, installer.size, installer.digest.slice('sha256:'.length))
  if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== signature.digest ||
      !verify(null, message, deps.publicKey, bytes)) throw new UpdateError('verification')
}

async function inspect(path: string) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
}

// The caller supplies an updater-only subdirectory in the local user profile.
async function cleanCache(dir: string, keep?: string) {
  if (!isAbsolute(dir)) throw new UpdateError('storage')
  const stat = await inspect(dir)
  if (!stat) return
  if (!stat.isDirectory()) throw new UpdateError('storage')
  for (const file of await readdir(dir, { withFileTypes: true })) {
    if (file.isFile() && file.name !== keep && /^Graphit-Setup-\d+\.\d+\.\d+\.exe(?:\.part)?$/.test(file.name))
      await unlink(join(dir, file.name))
  }
}

async function matchesInstaller(path: string, installer: Asset) {
  const existing = await inspect(path)
  if (!existing) return false
  if (!existing.isFile() || existing.nlink !== 1) throw new UpdateError('storage')
  if (existing.size !== installer.size) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return 'sha256:' + hash.digest('hex') === installer.digest
}

async function stage(dir: string, { installer, privateAccess }: Offer, deps: Dependencies) {
  await cleanCache(dir, installer.name)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, installer.name)
  if (await matchesInstaller(path, installer)) return path
  await unlink(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })

  const partial = path + '.part'
  const file = await open(partial, 'wx', 0o600)
  try {
    try {
      await file.writeFile(sizedPayload(installer, privateAccess, deps))
    } finally {
      await file.close()
    }
    if (!await matchesInstaller(partial, installer)) throw new UpdateError('verification')
    await rename(partial, path)
    return path
  } catch (error) {
    await unlink(partial)
    throw error
  }
}

function sameAsset(a: Asset, b: Asset) {
  return a.id === b.id && a.size === b.size && a.digest === b.digest
}

export function createGitHubUpdates(
  { currentVersion, cacheDir }: { currentVersion: string; cacheDir: string },
  deps: Dependencies = { fetch, gh: githubCLI, publicKey: UPDATE_PUBLIC_KEY },
) {
  let offered: Offer | undefined
  let busy = false
  async function exclusive<T>(action: () => Promise<T>) {
    if (busy) throw new UpdateError('busy')
    busy = true
    try {
      return await action()
    } catch (error) {
      if (error instanceof UpdateError) throw error
      throw new UpdateError('storage')
    } finally {
      busy = false
    }
  }
  const lookup = () => latest(currentVersion, deps).catch(error => {
    if (error instanceof UpdateError) throw error
    throw new UpdateError('network')
  })
  return {
    check: (): Promise<UpdateStatus> => exclusive(async () => {
      offered = undefined
      const offer = await lookup()
      await cleanCache(cacheDir, offer?.installer.name)
      offered = offer
      return offer ? { currentVersion, availableVersion: offer.version } : { currentVersion }
    }),
    download: (version: string): Promise<string> => exclusive(async () => {
      if (!offered || version !== offered.version) throw new UpdateError('changed')
      const candidate = await lookup()
      if (!candidate || candidate.version !== version || !sameAsset(candidate.installer, offered.installer) ||
          !sameAsset(candidate.signature, offered.signature)) {
        offered = undefined
        throw new UpdateError('changed')
      }
      await verifyOffer(candidate, deps)
      return stage(cacheDir, candidate, deps)
    }),
  }
}
