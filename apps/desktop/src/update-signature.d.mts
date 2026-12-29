import type { KeyObject } from 'node:crypto'

export const UPDATE_PUBLIC_KEY: string
export function updateManifest(version: string, name: string, size: number, sha256Hex: string): Buffer
export function verifyUpdateNotes(
  body: string, version: string, name: string, size: number, sha256Hex: string, publicKey: string | KeyObject,
): boolean
