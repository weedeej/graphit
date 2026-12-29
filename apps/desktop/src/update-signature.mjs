import { verify } from 'node:crypto'

export const UPDATE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAYNaMT076HTu6H6ShprzFdTJmNW7GD1JDnvHRTR2l6CQ=
-----END PUBLIC KEY-----`

export function updateManifest(version, name, size, sha256Hex) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ||
      name !== 'Graphit-Setup-' + version + '.exe' || !Number.isSafeInteger(size) || size <= 0 ||
      typeof sha256Hex !== 'string' || !/^[a-f0-9]{64}$/.test(sha256Hex))
    throw new Error('Invalid Graphit installer signature fields.')
  return Buffer.from(JSON.stringify({ schema: 1, version, files: [{ name, size, sha256: sha256Hex }] }))
}

export function verifyUpdateNotes(body, version, name, size, sha256Hex, publicKey) {
  if (typeof body !== 'string' || body.match(/<!--\s*graphit-update\s*:/g)?.length !== 1) return false
  const envelope = /<!-- graphit-update:\{"payload":"([^"]+)","signature":"([^"]+)"\} -->/.exec(body)
  if (!envelope) return false

  try {
    // Recreate the exact signed bytes from the tag and GitHub asset metadata.
    // This also rejects duplicate fields, unexpected files and alternate encodings.
    const payload = updateManifest(version, name, size, sha256Hex)
    const signature = Buffer.from(envelope[2], 'base64')
    return envelope[1] === payload.toString('base64') &&
      signature.length === 64 && signature.toString('base64') === envelope[2] &&
      verify(null, payload, publicKey, signature)
  } catch {
    return false
  }
}
