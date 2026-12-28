import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'

export type DiffBlock = {
  start: number
  end: number
  oldStart: number
  newStart: number
  removed: string[]
  added: string[]
}

export type GitEvidence = {
  path: string
  kind?: 'add' | 'delete'
  oldStart: number
  newStart: number
  digest: string
  rawDigest?: string
}

// A single file's regular unified diff. Reject the whole patch on any inconsistent
// range, rather than making an earlier, apparently valid fragment actionable.
export function parseChanges(diff: string): DiffBlock[] {
  if (typeof diff !== 'string' || diff.includes('\0')) return []
  const lines = diff.split('\n')
  if (lines.at(-1) === '') lines.pop()
  let i = 0
  if (lines[i]?.startsWith('diff --git ')) i++
  while (/^(?:index |(?:new file|deleted file|old|new) mode )/.test(lines[i])) i++
  if (lines[i]?.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) i += 2

  const blocks: DiffBlock[] = []
  let oldLine = 0, newLine = 0
  let oldEOF = false, newEOF = false
  while (i < lines.length) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?\r?$/.exec(lines[i++])
    if (!header || oldEOF || newEOF) return []
    const oldCount = Number(header[2] ?? 1), newCount = Number(header[4] ?? 1)
    // A zero-count range gives the preceding line number, including 0 at the start.
    const oldStart = Number(header[1]) - (oldCount ? 1 : 0)
    const newStart = Number(header[3]) - (newCount ? 1 : 0)
    const oldEnd = oldStart + oldCount, newEnd = newStart + newCount
    if (!Number.isSafeInteger(oldEnd) || !Number.isSafeInteger(newEnd) ||
        oldStart < oldLine || oldStart - oldLine !== newStart - newLine) return []
    oldLine = oldStart
    newLine = newStart
    const before = blocks.length
    let block: DiffBlock | undefined
    while (oldLine < oldEnd || newLine < newEnd) {
      const start = i
      const line = lines[i++]
      if (!line || !' +-'.includes(line[0])) return []
      const marker = /^\\ No newline at end of file\r?$/.test(lines[i])
      const crlfMarker = marker && lines[i].endsWith('\r')
      if (marker) i++
      if (line[0] === ' ') {
        block = undefined
      } else {
        if (!block) {
          // Adjacent runs split by a second header have no unchanged line
          // between them. They cannot represent independent selections.
          const previous = blocks.at(-1)
          if (previous && previous.newStart + previous.added.length === newLine) return []
          block = { start, end: i, oldStart: oldLine, newStart: newLine, removed: [], added: [] }
          blocks.push(block)
        }
        block.end = i
        const content = line.slice(1, crlfMarker && line.endsWith('\r') ? -1 : undefined) + (marker ? '' : '\n')
        if (line[0] === '-') block.removed.push(content)
        else block.added.push(content)
      }
      if (line[0] !== '+') {
        if (oldEOF || ++oldLine > oldEnd) return []
        oldEOF = marker
      }
      if (line[0] !== '-') {
        if (newEOF || ++newLine > newEnd) return []
        newEOF = marker
      }
    }
    if (blocks.length === before) return []
  }
  return blocks
}

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

// Git can normalize CRLF in its diff. Preserve newline state, and keep the
// exact line endings in the transient blocks and the whole-file digest.
function lineDigest(removed: string[], added: string[]) {
  const normalize = (line: string) => line.replace(/\r\n$/, '\n')
  return sha256(JSON.stringify([removed.map(normalize), added.map(normalize)]))
}

function proof(
  path: string, oldStart: number, newStart: number, removed: string[], added: string[], kind?: GitEvidence['kind'],
): GitEvidence {
  const digest = lineDigest(removed, added)
  const raw = kind === 'add' ? added : removed
  return { path, oldStart, newStart, digest, ...(kind && { kind, rawDigest: sha256(raw.join('')) }) }
}

export function changeEvidence(path: string, blocks: DiffBlock[], kind?: GitEvidence['kind']): GitEvidence[] {
  return blocks.map(({ oldStart, newStart, removed, added }) => proof(path, oldStart, newStart, removed, added, kind))
}

export function fileEvidence(path: string, type: string | undefined, diff: unknown): GitEvidence[] {
  if (typeof diff !== 'string' || !diff || diff.includes('\0')) return []
  if (type === 'update') return changeEvidence(path, parseChanges(diff))
  if (type !== 'add' && type !== 'delete') return []
  // The app server sends complete file contents for adds and deletes, even
  // when that file happens to contain text resembling unified diff headers.
  const lines = diff.match(/[^\n]*\n|[^\n]+$/g)!
  return [proof(path, 0, 0, type === 'delete' ? lines : [], type === 'add' ? lines : [], type)]
}

export function matchedChanges(
  path: string, blocks: DiffBlock[], evidence: GitEvidence[], kind?: GitEvidence['kind'],
): DiffBlock[] {
  if (!isAbsolute(path) || !Array.isArray(evidence)) return []
  if (kind && (blocks.length !== 1 || blocks[0].oldStart || blocks[0].newStart ||
      (kind === 'add' ? blocks[0].removed : blocks[0].added).length)) return []
  const positions = new Map<number, GitEvidence[]>()
  for (const proof of evidence) {
    if (proof?.path !== path || proof.kind !== kind || !Number.isSafeInteger(proof.newStart) ||
        !Number.isSafeInteger(proof.oldStart) || proof.oldStart < 0) continue
    if (!positions.has(proof.newStart)) positions.set(proof.newStart, [])
    positions.get(proof.newStart)!.push(proof)
  }
  // The provider edits the working tree, while Git compares it to the index.
  // Earlier edits can displace the old position. Never search for a matching
  // string at a different position in the resulting file.
  let unrelatedOffset = 0
  return blocks.filter(({ oldStart, newStart, removed, added }) => {
    const candidates = positions.get(newStart)
    if (candidates) {
      const hash = lineDigest(removed, added)
      if (candidates.some(proof => proof.digest === hash &&
          (proof.oldStart === oldStart || proof.oldStart === newStart || proof.oldStart === oldStart + unrelatedOffset))) {
        return true
      }
    }
    unrelatedOffset += added.length - removed.length
    return false
  })
}
