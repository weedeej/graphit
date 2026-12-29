import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { ExternalApplication, LiveTarget } from './application'
import type { DesktopSession } from './background'
import { completedEdits, nodeResultActivity, nodeResultLabel } from './experiment'
import { ExternalTargetError, resolveExternalTarget, targetUnavailable } from './external-targets'
import { previewChoices } from './preview-choices'
import { pinKinds, pinScopes } from './project-pins'
import { parseReply, renderedReply } from './reply-markdown'
import { validPreviewTarget, validResultNotes, type PassageNote, type ResultEvidence, type ResultNote } from './result-evidence'
import { activityMetadata, timingView } from './run-view'
import type { ResultOrigin } from './shared'
import { selectedSources, sourceTargets } from './source-targets'
import { canSteerPin, codeSelection, reviewSelection, selectionSensitivity, sourceName, type SteeringSelection } from './steering-selection'
import { activityBody } from './subagent-activity'

const nonblank = z.string().regex(/\S/)
export const resultIds = {
  projectId: nonblank, canvasId: nonblank.optional(), nodeId: nonblank.optional(), chatId: nonblank.optional(),
  turn: z.int().positive().optional(), attemptId: nonblank.optional(),
}
export const exactResult = { ...resultIds, output: z.string() }
export const passage = z.strictObject({
  quote: nonblank, start: z.int().nonnegative(), end: z.int().positive().optional(), plain: z.boolean(),
})
const annotation = passage.extend({ note: nonblank })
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
  passage.extend({ kind: z.literal('passage') }),
  z.strictObject({ kind: z.literal('annotation'), annotation }),
  z.strictObject({ kind: z.literal('check'), id: nonblank }),
  z.strictObject({ kind: z.literal('activity'), id: nonblank }),
])
export const pinFields = { kind: z.enum(pinKinds), scope: z.enum(pinScopes), text: nonblank.trim() }
const result = z.strictObject(exactResult)
const excerpt = { result, passage: passage.optional(), editedText: nonblank.optional() }
export const steeringSelection = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('result'), ...excerpt }),
  z.strictObject({ kind: z.literal('code'), ...excerpt, target: nonblank, start: z.int().nonnegative(), quote: nonblank }),
  z.strictObject({ kind: z.literal('preview'), result, preview: feedback.shape.preview, target: feedback.shape.target,
    note: nonblank.optional() }),
  z.strictObject({ kind: z.literal('pin'), id: nonblank, revision: z.int().positive(), editedText: nonblank.optional() }),
])
type Selection = z.infer<typeof steeringSelection>

type ResultInput = Omit<z.infer<typeof result>, 'output'> & { output?: string }
type Passage = Omit<PassageNote, 'note'>
type ResultApplication = Pick<ExternalApplication, 'snapshot' | 'saveResultNotes' | 'saveChatResultNotes' |
  'resultPreview' | 'openResultSource' | 'getActivity'>

function lookup(session: DesktopSession, { turn, attemptId, output, ...ids }: ResultInput) {
  resolveExternalTarget(session, ids)
  const { projectId, chatId, canvasId, nodeId } = ids
  if (chatId !== undefined && turn !== undefined) {
    const reply = session.live?.chats.find(chat => chat.id === chatId)?.turns[turn - 1]
    if (!reply) throw new ExternalTargetError(targetUnavailable)
    return {
      ids: { projectId, chatId, turn } as const, source: 'Quick Chat · Turn ' + turn, status: reply.status,
      ...timingView(reply), output: reply.reply, notes: reply.resultNotes ?? [], resultRevisions: reply.resultRevisions ?? [],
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
  // Editing or retrying can clear the last result while older failures remain in Activity.
  if (node.additionOf !== undefined || (!event && !node.resultEvidence &&
      !canvas.activity.some(item => item.nodeId === nodeId && item.kind === 'tool' && item.status === 'failed' && item.text.trim()))) {
    throw new ExternalTargetError(targetUnavailable)
  }
  return {
    ids: { projectId, canvasId, nodeId } as const, source: nodeResultLabel(canvas, node, session.canvases),
    ...timingView(event), status: event?.status ?? null, output: event?.output ?? '', notes: event?.resultNotes ?? [],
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
  const checks = activity.flatMap(item => {
    const { id, kind, text, status } = item
    return kind === 'tool' && status && text.trim() && (status === 'failed' || activityBody(item).startsWith('Run '))
      ? [{ id, text, status, ...activityMetadata(item) }] : []
  })
  const failedChecks = checks.filter(item => item.status === 'failed').map(({ status, ...check }) => check)
  const parsed = settled ? parseReply(output) : []
  const choices = settled ? previewChoices(output, parsed) : []
  const sources = sourceTargets(output, undefined, parsed)
  const layout = renderedReply(parsed)
  const rendered = layout.text

  function sourceChoices(passage?: Passage) {
    if (!passage) return sources
    requireOutput()
    checkPassage(passage)
    return selectedSources(output, passage, layout)
  }

  function view(passage?: Passage) {
    return {
      ...ids, ...result, ...(latest && { attemptId: latest.attemptId }), rendered, sources: sourceChoices(passage),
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
    if ((!plain && end === undefined) || stop <= start || stop > text.length ||
        (text.slice(start, stop) !== quote && (plain || layout.visible(start, stop) !== quote))) {
      throw new ExternalTargetError('Choose a passage from output or rendered with matching UTF-16 offsets.')
    }
  }

  function evidence(selection: z.infer<typeof evidenceSelection>): ResultEvidence {
    if (selection.kind === 'activity') {
      if (ids.chatId !== undefined) throw new ExternalTargetError('Choose a node activity entry.')
      const matches = application.getActivity(ids).activity.filter(item =>
        item.id === selection.id && item.kind === 'tool' && item.status === 'failed' && item.text.trim())
      if (matches.length !== 1) throw new ExternalTargetError('Choose a failed tool from graphit_get_activity for this node.')
      return { source, quote: matches[0].text, failed: true }
    }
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

  async function open(target: string, confirm?: boolean, passage?: Passage) {
    if (!sourceChoices(passage).includes(target)) throw new ExternalTargetError('Choose a source from graphit_get_result.')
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

  async function steering(selection: Exclude<Selection, { kind: 'pin' }>): Promise<SteeringSelection> {
    requireOutput()
    if (selection.kind === 'preview') {
      const { preview: selected, target, note } = selection
      const snapshot = await preview(selected.source)
      if (!validPreviewTarget(target) || snapshot.preview.revision !== selected.revision ||
          (snapshot.content.kind === 'image' && (target.kind !== 'region' || target.scroll))) {
        throw new ExternalTargetError('Choose a target on the current preview.')
      }
      return { kind: 'preview', source: read().source, preview: selected, target, note: note?.trim() }
    }
    const { passage } = selection
    if (selection.kind === 'code') {
      // Never launch a web link while attaching code. Open resolves only a
      // verified destination and reuses the desktop project-file checks.
      const { source: file } = await open(selection.target, false, passage)
      read()
      if (!file || !file.text.startsWith(selection.quote, selection.start)) {
        throw new ExternalTargetError('Select code from the current file.')
      }
      return codeSelection(file, selection.start, selection.quote)
    }
    if (passage) checkPassage(passage)
    const quote = passage?.quote ?? output
    const code = passage && !passage.plain && layout.code.some(range =>
      range.start <= passage.start && passage.end! <= range.end)
    return { kind: code ? 'code' : 'result', source, quote, ...selectionSensitivity(output, quote) }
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

  return { view, evidence, open, preview, save, requireOutput, origin, steering }
}

function pinnedSelection(session: DesktopSession, target: LiveTarget, input: Extract<Selection, { kind: 'pin' }>): SteeringSelection {
  resolveExternalTarget(session, target)
  const project = session.projects.find(project => project.id === target.projectId)!
  const pin = project.pins?.find(pin => pin.id === input.id && pin.revision === input.revision)
  const node = 'nodeId' in target ? target : undefined
  const context = 'chatId' in target
    ? session.live?.chats.find(chat => chat.id === target.chatId)?.submitted?.context
    : session.canvases.find(canvas => canvas.id === target.canvasId)?.graph.nodes.find(n => n.id === target.nodeId)?.context
  if (!pin || !canSteerPin(pin, context, node?.canvasId, node?.nodeId)) {
    throw new ExternalTargetError('Choose a current pin included by this target.')
  }
  return { kind: 'pin', source: sourceName(pin.source, session.canvases), quote: pin.text, pin }
}

export async function selectionGuidance(application: ResultApplication, target: LiveTarget, input: Selection,
  guidance: string, scope: (projectId: string) => boolean) {
  if (!scope(target.projectId) || ('result' in input && input.result.projectId !== target.projectId)) {
    throw new ExternalTargetError(targetUnavailable)
  }
  const selection = input.kind === 'pin' ? pinnedSelection(application.snapshot(), target, input)
    : await externalResult(application, input.result, scope).steering(input)
  const review = reviewSelection(selection, guidance, input.kind === 'preview' ? undefined : input.editedText)
  if (!review.ready) throw new ExternalTargetError('Remove credentials and secrets before sending.')
  return review.outgoing
}
