// Plain offsets refer to the original string. Rendered selections can include
// visible line breaks that don't count towards the end offset in the DOM.
export type ResultNote = { quote: string; start: number; end?: number; plain: boolean; note: string }
export type ResultEvidence = { source: string; quote: string; note?: string; failed?: boolean }

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every(key => keys.includes(key))
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

export function validResultEvidence(value: unknown): value is ResultEvidence {
  return fields(value, ['source', 'quote', 'note', 'failed']) && text(value.source) && text(value.quote) &&
    (value.note === undefined || text(value.note)) && (value.failed === undefined || typeof value.failed === 'boolean')
}

export function validResultNotes(notes: unknown, output: string): notes is ResultNote[] {
  if (!Array.isArray(notes)) return false
  for (const item of notes) {
    if (!fields(item, ['quote', 'start', 'end', 'plain', 'note'])) return false
    const { quote, start, end, plain, note } = item
    if (!text(quote) || !text(note) || typeof plain !== 'boolean' ||
      typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0 ||
      (end !== undefined && (typeof end !== 'number' || !Number.isSafeInteger(end) || end <= start))) return false
    if (plain && (!output.startsWith(quote, start) || (end !== undefined && end !== start + quote.length))) return false
  }
  return true
}
