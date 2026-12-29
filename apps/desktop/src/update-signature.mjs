export const UPDATE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAYNaMT076HTu6H6ShprzFdTJmNW7GD1JDnvHRTR2l6CQ=
-----END PUBLIC KEY-----`

/** Bind the installer name (including version), byte length and SHA-256 to the release key. */
export function updateSignatureMessage(name, size, sha256Hex) {
  if (!/^Graphit-Setup-\d+\.\d+\.\d+\.exe$/.test(name) ||
      !Number.isSafeInteger(size) || size <= 0 || !/^[a-f0-9]{64}$/.test(sha256Hex))
    throw new Error('Invalid Graphit installer signature fields.')
  return Buffer.from([name, String(size), sha256Hex, ''].join('\n'), 'utf8')
}
