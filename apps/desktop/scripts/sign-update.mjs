import { createHash, createPrivateKey, createPublicKey, randomUUID, sign } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { parseEnv } from 'node:util'
import { UPDATE_PUBLIC_KEY, updateManifest, verifyUpdateNotes } from '../src/update-signature.mjs'

class SigningError extends Error {}

async function loadKey(file, publicKey) {
  let key
  try {
    const { GRAPHIT_UPDATE_PRIVATE_KEY: encoded } = parseEnv(await readFile(file, 'utf8'))
    const der = Buffer.from(encoded, 'base64')
    if (der.toString('base64') !== encoded) throw new Error()
    key = createPrivateKey({ key: der, type: 'pkcs8', format: 'der' })
  } catch {
    // Do not echo the environment file, key or parser diagnostics.
    throw new SigningError('Could not load GRAPHIT_UPDATE_PRIVATE_KEY as base64 PKCS#8 from the supplied file.')
  }
  if (key.asymmetricKeyType !== 'ed25519' || !createPublicKey(key).equals(publicKey)) {
    throw new SigningError('The signing key does not match the Graphit Ed25519 update key.')
  }
  return key
}

export async function signInstaller(installer, envFile, pinnedKey) {
  if (!isAbsolute(installer) || !isAbsolute(envFile)) {
    throw new SigningError('Supply absolute paths for both the installer and the environment file.')
  }
  const { version } = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'))
  const desktop = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const name = basename(installer)
  if (version !== desktop.version || name !== 'Graphit-Setup-' + version + '.exe') {
    throw new SigningError('The installer filename must match both Graphit package versions.')
  }

  const publicKey = createPublicKey(pinnedKey)
  const key = await loadKey(envFile, publicKey)
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(installer)) {
    size += chunk.length
    hash.update(chunk)
  }
  const digest = hash.digest('hex')
  const payload = updateManifest(version, name, size, digest)
  const envelope = JSON.stringify({
    payload: payload.toString('base64'),
    signature: sign(null, payload, key).toString('base64'),
  })
  const output = join(dirname(installer), 'Graphit-GitHub-Update-' + version + '.md')
  const staging = output + '.' + randomUUID()
  try {
    await writeFile(staging, '<!-- graphit-update:' + envelope + ' -->\n', { flag: 'wx' })
    if (!verifyUpdateNotes(await readFile(staging, 'utf8'), version, name, size, digest, publicKey)) {
      throw new SigningError('Graphit update signature verification failed.')
    }
    await rename(staging, output)
  } finally {
    await rm(staging, { force: true })
  }
  return output
}

if (process.argv[1] && !relative(process.argv[1], import.meta.filename)) {
  try {
    if (process.argv.length !== 4) {
      throw new SigningError('Usage: npm run sign:update -- <absolute installer path> <absolute env file path>')
    }
    const output = await signInstaller(process.argv[2], process.argv[3], UPDATE_PUBLIC_KEY)
    console.log('Signed and verified ' + output)
  } catch (error) {
    console.error(error instanceof SigningError ? error.message : 'Failed to sign the Graphit installer. Check the installer and output paths.')
    process.exitCode = 1
  }
}
