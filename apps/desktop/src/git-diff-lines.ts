// Comment anchors index the raw diff. Only ordinary unified hunk rows have file line numbers.
export function diffLines(diff: string) {
  let oldLine = 0, newLine = 0, removed = 0, added = 0
  return diff.split('\n').map(text => {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text)
    const row: { text: string; before?: number; after?: number } = { text }
    if (header) {
      oldLine = Number(header[1])
      removed = Number(header[2] ?? 1)
      newLine = Number(header[3])
      added = Number(header[4] ?? 1)
    } else {
      if (removed && (text[0] === '-' || text[0] === ' ')) {
        row.before = oldLine++
        removed--
      }
      if (added && (text[0] === '+' || text[0] === ' ')) {
        row.after = newLine++
        added--
      }
    }
    return row
  })
}
