import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { ExternalApplication } from './application'
import type { DesktopSession } from './background'
import { completedEdits, nodeResultActivity, nodeResultLabel } from './experiment'
import { ExternalTargetError, resolveExternalTarget, targetUnavailable } from './external-targets'
import { previewChoices } from './preview-choices'
import { pinKinds, pinScopes } from './project-pins'
import { parseReply, renderedReply } from './reply-markdown'
import { validResultNotes, type PassageNote, type ResultEvidence, type ResultNote } from './result-evidence'
import type { ResultOrigin } from './shared'
import { sourceTargets } from './source-targets'

const nonblank = z.string().regex(/\S/)
const passage = { quote: nonblank, start: z.int().nonnegative(), end: z.int().positive().optional(), plain: z.boolean() }
const annotation = z.strictObject({ ...passage, note: nonblank })
const point = { x: z.number(), y: z.number() }
const target = {
  rect: z.strictObject({ ...point, width: z.number().positive(), height: z.number().positive() }),
  viewport: z.strictObject({ width: z.int().positive(), height: z.int().positive() }),
  scroll: z.strictObject(point).optional(),
}
const feedback = z.strictObject({
  preview: z.strictObject({ source: nonblank, revision: z.hash('sha256') }), note: nonblank,
  target: z.union([
    z.strictObject({ kind: z.literal('element'), selector: nonblank, ...target }),
    z.strictObject({ kind: z.literal('region'), ...target }),
  ]),
})
export const resultNotes = z.array(z.union([annotation, feedback]))
export const evidenceSelection = z.union([
  z.strictObject({ kind: z.literal('output') }),
  z.strictObject({ kind: z.literal('passage'), ...passage }),
  z.strictObject({ kind: z.literal('annotation'), annotation }),
  z.strictObject({ kind: z.literal('check'), id: nonblank }),
])
export const pinFields = { kind: z.enum(pinKinds), scope: z.enum(pinScopes), text: nonblank.trim() }

type ResultInput = {
  projectId: string; canvasId?: string; nodeId?: string; chatId?: string; turn?: number
  attemptId?: string; output?: string
}
type Passage = Omit<PassageNote, 'note'>
type ResultApplication = Pick<ExternalApplication, 'snapshot' | 'saveResultNotes' | 'saveChatResultNotes' |
  'resultPreview' | 'openResultSource'>

function lookup(session: DesktopSession, { turn, attemptId, output, ...ids }: ResultInput) {
  resolveExternalTarget(session, ids)
  const { projectId, chatId, canvasId, nodeId } = ids
  if (chatId !== undefined && turn !== undefined) {
    const reply = session.live?.chats.find(chat => chat.id === chatId)?.turns[turn - 1]
    if (!reply) throw new ExternalTargetError(targetUnavailable)
    return {
      ids: { projectId, chatId, turn } as const, source: 'Quick Chat · Turn ' + turn, status: reply.status,
      output: reply.reply, notes: reply.resultNotes ?? [], resultRevisions: reply.resultRevisions ?? [],
      latest: reply.usageAttempts?.at(-1), activity: reply.activity, additions: [], resultEvidence: null,
    }
  }
  if (canvasId === undefined || nodeId === undefined || turn !== undefined) {
    throw new ExternalTargetError('Choose a canvasId and nodeId, or a chatId and one-based turn.')
  }
  const canvas = session.canvases.find(doc => doc.id === canvasId)!
  const node = canvas.graph.nodes.find(item => item.id === nodeId)!
  const event = canvas.progress.find(item => item.nodeId === nodeId)
  const activity = nodeResultActivity(canvas, nodeId)
  // Editing the node can clear output while its failed tools remain in Activity.
  if (node.additionOf !== undefined || (!event && !node.resultEvidence &&
      !activity.some(item => item.kind === 'tool' && item.status === 'failed' && item.text.trim()))) {
    throw new ExternalTargetError(targetUnavailable)
  }
  return {
    ids: { projectId, canvasId, nodeId } as const, source: nodeResultLabel(canvas, node, session.canvases),
    status: event?.status ?? null, output: event?.output ?? '', notes: event?.resultNotes ?? [],
    resultRevisions: event?.resultRevisions ?? [], additions: event?.additions ?? [], resultEvidence: node.resultEvidence ?? null,
    latest: canvas.usageAttempts?.findLast(attempt => attempt.nodeId === nodeId), activity,
  }
}

export function externalResult(application: ResultApplication, input: ResultInput, scope: (projectId: string) => boolean) {
  const { projectId } = input
  function authorize() {
    if (!scope(projectId)) throw new ExternalTargetError(targetUnavailable)
  }
  function read() {
    authorize()
    const result = lookup(application.snapshot(), input)
    // Only discovery can omit an existing attempt. A retry may have identical output.
    if ((input.output !== undefined && result.output !== input.output) ||
        ((input.output !== undefined || input.attemptId !== undefined) && result.latest?.attemptId !== input.attemptId)) {
      throw new ExternalTargetError('The result has changed. Refresh graphit_get_result.')
    }
    return result
  }
  const { ids, latest, activity, ...result } = read()
  const { status, output, notes, source } = result
  const settled = !!output.trim() && status !== null && status !== 'waiting' && status !== 'running' && latest?.status !== 'running'
  const checks = activity.flatMap(({ id, kind, text, status }) =>
    kind === 'tool' && status && text.trim() && (status === 'failed' || text.startsWith('Run ')) ? [{ id, text, status }] : [])
  const failedChecks = checks.filter(item => item.status === 'failed').map(({ id, text }) => ({ id, text }))
  const parsed = settled ? parseReply(output) : []
  const choices = settled ? previewChoices(output, parsed) : []
  const sources = sourceTargets(output, undefined, parsed)
  const rendered = renderedReply(parsed)

  function view() {
    return {
      ...ids, ...result, ...(latest && { attemptId: latest.attemptId }), rendered, sources,
      previews: choices.map(choice => choice.source), checks, failedChecks, editedPaths: [...new Set(activity.flatMap(completedEdits))],
    }
  }

  function requireOutput() {
    if (!settled) throw new ExternalTargetError('Choose a settled, nonempty result.')
  }

  function origin(): ResultOrigin {
    requireOutput()
    const target = ids.chatId === undefined ? { canvasId: ids.canvasId, nodeId: ids.nodeId } : ids
    return { ...target, ...(latest && { attemptId: latest.attemptId }) }
  }

  function checkPassage({ quote, plain, start, end }: Passage) {
    const text = plain ? output : rendered
    const stop = end ?? start + quote.length
    if ((!plain && end === undefined) || stop > text.length || text.slice(start, stop) !== quote) {
      throw new ExternalTargetError('Choose a passage from output or rendered with matching UTF-16 offsets.')
    }
  }

  function evidence(selection: z.infer<typeof evidenceSelection>): ResultEvidence {
    if (selection.kind === 'check') {
      const matches = failedChecks.filter(item => item.id === selection.id)
      if (matches.length !== 1) throw new ExternalTargetError('Choose a failed check from graphit_get_result.')
      return { source, quote: matches[0].text, failed: true }
    }
    requireOutput()
    const origin = { source, ...((status === 'failed' || status === 'error') && { failed: true }) }
    if (selection.kind === 'annotation') {
      const saved = notes.find(note => isDeepStrictEqual(note, selection.annotation))
      if (!saved || !('quote' in saved)) throw new ExternalTargetError('Choose a saved passage annotation from graphit_get_result.')
      return { ...origin, quote: saved.quote, note: saved.note }
    }
    if (selection.kind === 'output') return { ...origin, quote: output }
    checkPassage(selection)
    return { ...origin, quote: selection.quote }
  }

  async function open(target: string, confirm?: boolean) {
    if (!sources.includes(target)) throw new ExternalTargetError('Choose a source from graphit_get_result.')
    if (/^https?:\/\//i.test(target) && !confirm) throw new ExternalTargetError('Confirm the web destination before opening it.')
    const source = await application.openResultSource(projectId, target)
    authorize()
    return { source }
  }

  async function preview(source: string) {
    const choice = choices.find(item => item.source === source)
    if (!choice) throw new ExternalTargetError('Choose a preview from graphit_get_result.')
    const snapshot = await application.resultPreview(projectId, choice.source, choice.html)
    authorize()
    return snapshot
  }

  async function save(next: ResultNote[]) {
    requireOutput()
    if (!validResultNotes(next, output)) throw new ExternalTargetError('Invalid result annotation.')
    const retained = [...notes]
    const snapshots = new Map<string, { revision: string; image: boolean }>()
    for (const note of next) {
      // Keep stale preview feedback. Desktop passages can include visual
      // line breaks absent from DOM offsets, even when editing only the note.
      const index = retained.findIndex(old => 'quote' in note && 'quote' in old
        ? old.plain === note.plain && old.start === note.start && old.end === note.end && old.quote === note.quote
        : isDeepStrictEqual(note, old))
      if (index >= 0) {
        retained.splice(index, 1)
        continue
      }
      if ('quote' in note) {
        checkPassage(note)
        continue
      }
      const { source, revision } = note.preview
      let current = snapshots.get(source)
      if (!current) {
        const snapshot = await preview(source)
        current = { revision: snapshot.preview.revision, image: snapshot.content.kind === 'image' }
        snapshots.set(source, current)
      }
      if (current.revision !== revision || (current.image && (note.target.kind !== 'region' || note.target.scroll))) {
        throw new ExternalTargetError('Choose a target on the current preview.')
      }
    }
    if (snapshots.size && !isDeepStrictEqual(read().notes, notes)) {
      throw new ExternalTargetError('The notes have changed. Refresh graphit_get_result.')
    }
    if (ids.chatId !== undefined) await application.saveChatResultNotes(ids.chatId, ids.turn - 1, output, next)
    else await application.saveResultNotes(ids.canvasId, ids.nodeId, output, next, latest?.attemptId)
    return externalResult(application, input, scope).view()
  }

  return { view, evidence, open, preview, save, requireOutput, origin }
}
