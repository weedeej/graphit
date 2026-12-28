import type { CodexField } from './codex-request'
import type { CanvasDoc, Project } from './shared'

export const pinKinds = ['objective', 'constraint', 'reference', 'decision'] as const
export const pinScopes = ['project', 'canvas', 'node'] as const
export type PinKind = typeof pinKinds[number]
export type PinScope = typeof pinScopes[number]
export type PinDraft = { kind: PinKind; scope: PinScope; text: string }
export type PinOrigin = { canvasId: string; nodeId: string; attemptId?: string }
type ChoiceSource = { requestId?: number; fieldIndex?: number }
export type NodePinSource = PinOrigin & ChoiceSource
// Existing project pins can still refer to a Quick Chat turn.
export type PinSource = NodePinSource | ({ chatId: string; turn: number; attemptId?: string } & ChoiceSource)
export type ProjectPin = PinDraft & { id: string; source: PinSource; revision: number; retired?: true }

export function pinsFor(project: Pick<Project, 'pins'>, canvasId?: string, nodeId?: string): ProjectPin[] {
  return (project.pins ?? []).filter(({ retired, scope, source }) => !retired && (scope === 'project' ||
    ('canvasId' in source && source.canvasId === canvasId && (scope === 'canvas' || source.nodeId === nodeId))))
}

const credential = /(?:pass(?:word|phrase|code|wd)|pwd|token|secret|(?:api|private|access)[ _-]?key|authorization|cookie|credentials?|session[ _-]?id|otp)\b/i
const sensitiveField = new RegExp('\\b' + credential.source, 'i')
const secretPatterns = [
  // Capture just the value so selecting it without the key is also caught.
  new RegExp(credential.source + String.raw`["'\x60]?\s*(?:[:=]|\bis\b)\s*(?:"([^"\n]+)"|'([^'\n]+)'|\x60?([^\s\x60,;&<>]+))`, 'gi'),
  /--(?:password|passphrase|token|api-key|secret|access-token|auth-token)\s+["']?([^\s'"]+)/gi,
  /\bbearer\s+(?!(?:tokens?|authentication|auth)(?=[\s.,;:!?]|$))([\w.+/=-]+)/gi,
  /\bauthorization\s*:\s*basic\s+([\w+/=]+)/gi,
  /\/\/(?:[^\s/?#@:]*:)?([^\s/?#@]+)@/g,
  /[?&](?:key|sig|signature|x-amz-signature|x-goog-signature)=([^\s&#]+)/gi,
  /-----BEGIN [\w ]*PRIVATE KEY-----(?:\s+([\w+/=\s]+))?/gi,
  /\b(?:sk-|[sr]k_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|ya29\.)[\w-]+/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[\w-]*\.[\w-]+\.[\w-]+/g,
  /\bnpm_(?=[a-zA-Z0-9]*[A-Z0-9])[a-zA-Z0-9]+\b/g,
]

function* sensitiveValues(text: string) {
  for (const pattern of secretPatterns) {
    for (const match of text.matchAll(pattern)) yield match[1] ?? match[2] ?? match[3] ?? match[0]
  }
}

export function looksSensitive(text: string): boolean {
  return !sensitiveValues(text).next().done
}

export function copiesSensitiveValue(output: string, text: string): boolean {
  if (looksSensitive(text)) return true
  const selected = text.trim()
  if (!selected) return false
  for (const value of sensitiveValues(output)) {
    if (text.includes(value) || value.includes(selected)) return true
  }
  return false
}

export function canPinField(field: CodexField): boolean {
  if (!field || typeof field.id !== 'string' || typeof field.label !== 'string') return false
  const name = (field.id + ' ' + field.label).replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ')
  return field.type !== 'password' && field.type !== 'json' && !sensitiveField.test(name) &&
    !looksSensitive(field.id) && !looksSensitive(field.label) && !looksSensitive(field.value ?? '') &&
    !field.options?.some(option => typeof option.value !== 'string' || typeof option.label !== 'string' ||
      looksSensitive(option.value) || looksSensitive(option.label))
}

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every(key => keys.includes(key))
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[\w.:-]+$/.test(value) && !looksSensitive(value)
}

function positive(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function validPinSource(value: unknown): value is PinSource {
  const keys = ['attemptId', 'requestId', 'fieldIndex']
  if (!(fields(value, [...keys, 'canvasId', 'nodeId']) && identifier(value.canvasId) &&
        typeof value.nodeId === 'string' && value.nodeId.trim() && !looksSensitive(value.nodeId)) &&
      !(fields(value, [...keys, 'chatId', 'turn']) && identifier(value.chatId) && positive(value.turn))) return false
  if (value.attemptId !== undefined && !identifier(value.attemptId)) return false
  if (value.requestId === undefined && value.fieldIndex === undefined) return true
  return value.attemptId !== undefined && positive(value.requestId) && typeof value.fieldIndex === 'number' &&
    Number.isSafeInteger(value.fieldIndex) && value.fieldIndex >= 0
}

export function validNodePinSource(value: unknown): value is NodePinSource {
  return validPinSource(value) && 'canvasId' in value
}

const draftKeys = ['kind', 'scope', 'text']

export function checkPinDraft(value: unknown, source: PinSource): asserts value is PinDraft {
  if (!fields(value, draftKeys) ||
    !pinKinds.some(kind => kind === value.kind) || !pinScopes.some(scope => scope === value.scope) ||
    ('chatId' in source && value.scope !== 'project') ||
    typeof value.text !== 'string' || !value.text.trim()) throw new Error('Invalid project pin.')
  if (looksSensitive(value.text)) throw new Error('Remove credentials and secrets before pinning.')
}

export function checkProjectPins(project: Project, canvases: CanvasDoc[], unavailable?: ReadonlySet<string>) {
  const { pins } = project
  if (pins === undefined) return
  if (!Array.isArray(pins)) throw new Error('Invalid project pins.')
  const seen = new Set<string>()
  for (const pin of pins) {
    if (!fields(pin, [...draftKeys, 'id', 'source', 'revision', 'retired']) || !identifier(pin.id) ||
        seen.has(pin.id) || !validPinSource(pin.source) || !positive(pin.revision) ||
        (pin.retired !== undefined && pin.retired !== true)) throw new Error('Invalid saved project pin.')
    seen.add(pin.id)
    const { source, kind, scope, text } = pin
    checkPinDraft({ kind, scope, text }, source)
    if ('canvasId' in source) {
      // Nodes can be removed after pinning. Their attempts stay with the original canvas.
      const canvas = canvases.find(doc => doc.id === source.canvasId)
      // The index still owns this source. Verify its project and attempt when it can be read again.
      if (!canvas && unavailable?.has(source.canvasId)) continue
      if (canvas?.projectId !== project.id || (source.attemptId !== undefined && !canvas.usageAttempts?.some(
        attempt => attempt.attemptId === source.attemptId && attempt.nodeId === source.nodeId,
      ))) throw new Error('Invalid project pin source.')
    }
  }
}
