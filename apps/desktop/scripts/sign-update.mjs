import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, relative } from 'node:path'
import { parseEnv } from 'node:util'
import { UPDATE_PUBLIC_KEY, updateSignatureMessage } from '../src/update-signature.mjs'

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
  const message = updateSignatureMessage(name, size, hash.digest('hex'))
  const signature = sign(null, message, key)
  const output = installer + '.sig'
  const staging = output + '.' + randomUUID()
  try {
    await writeFile(staging, signature, { flag: 'wx' })
    if (!verify(null, message, publicKey, await readFile(staging))) {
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
