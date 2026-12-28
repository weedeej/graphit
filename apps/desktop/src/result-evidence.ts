import type { PreviewContent } from './result-source'

// Plain offsets refer to the original string. Rendered selections can include
// visible line breaks that don't count towards the end offset in the DOM.
export type PassageNote = { quote: string; start: number; end?: number; plain: boolean; note: string }

// Store the viewport in CSS pixels and the selection as fractions of that viewport.
export type PreviewSize = { width: number; height: number }
export type PreviewPoint = { x: number; y: number }
export type PreviewRect = PreviewPoint & PreviewSize
export type PreviewTarget = { rect: PreviewRect; viewport: PreviewSize; scroll?: PreviewPoint } & (
  | { kind: 'element'; selector: string }
  | { kind: 'region' }
)
export type PreviewNote = { preview: { source: string; revision: string }; target: PreviewTarget; note: string }
export type ResultNote = PassageNote | PreviewNote
export type ResultEvidence = { source: string; quote: string; note?: string; failed?: boolean }

export async function previewSnapshot<T extends PreviewContent>(source: string, content: T) {
  // Hash the snapshot sent to the surface, never a second read of a mutable file.
  const bytes = new TextEncoder().encode(content.kind === 'html' ? content.html : content.url)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const revision = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  return { content, preview: { source, revision } }
}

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

function pixels(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function normalizedSpan(start: unknown, size: unknown) {
  // A selection ending at the viewport edge can round just past it.
  return typeof start === 'number' && start >= 0 && start < 1 &&
    typeof size === 'number' && size > 0 && start + size <= 1 + Number.EPSILON
}

function validPreviewNote(value: unknown): value is PreviewNote {
  if (!fields(value, ['preview', 'target', 'note']) || !text(value.note)) return false
  const { preview, target } = value
  if (!fields(preview, ['source', 'revision']) || !text(preview.source) ||
    typeof preview.revision !== 'string' || !/^[a-f0-9]{64}$/.test(preview.revision)) return false
  return validPreviewTarget(target)
}

export function validPreviewTarget(target: unknown): target is PreviewTarget {
  if (!fields(target, ['kind', 'selector', 'rect', 'viewport', 'scroll'])) return false
  const { kind, selector, rect, viewport, scroll } = target
  return (kind === 'element' ? text(selector) : kind === 'region' && !('selector' in target)) &&
    (scroll === undefined || (fields(scroll, ['x', 'y']) && Number.isFinite(scroll.x) && Number.isFinite(scroll.y))) &&
    fields(viewport, ['width', 'height']) && pixels(viewport.width) && pixels(viewport.height) &&
    fields(rect, ['x', 'y', 'width', 'height']) && normalizedSpan(rect.x, rect.width) && normalizedSpan(rect.y, rect.height)
}

export function validResultNotes(notes: unknown, output: string): notes is ResultNote[] {
  if (!Array.isArray(notes)) return false
  for (const item of notes) {
    if (validPreviewNote(item)) continue
    if (!fields(item, ['quote', 'start', 'end', 'plain', 'note'])) return false
    const { quote, start, end, plain, note } = item
    if (!text(quote) || !text(note) || typeof plain !== 'boolean' ||
      typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0 ||
      (end !== undefined && (typeof end !== 'number' || !Number.isSafeInteger(end) || end <= start))) return false
    if (plain && (!output.startsWith(quote, start) || (end !== undefined && end !== start + quote.length))) return false
  }
  return true
}
