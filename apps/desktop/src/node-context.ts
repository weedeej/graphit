import { resolveMentions, resolveReference, type ResolvedReference } from './canvas-mentions'
import { looksSensitive, type ProjectPin } from './project-pins'
import type { CanvasDoc, Mention, Step } from './shared'

export type ContextRef = { id: string; nodeId?: string }

// Store selections only. Source content is read from the owning project at dispatch.
export type ContextLinks = {
  references?: ContextRef[]
  detachedMentions?: ContextRef[]
  excludedPins?: string[]
  excludedParents?: string[]
  includedAncestors?: string[]
  excludeEvidence?: true
}

function identifier(value: unknown) {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0') && !looksSensitive(value)
}

function validRef(value: unknown) {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
  const { id, nodeId } = value as ContextRef
  return Object.keys(value).every(key => key === 'id' || key === 'nodeId') &&
    identifier(id) && (nodeId === undefined || identifier(nodeId))
}

export function validContext(value: unknown): value is ContextLinks | undefined {
  if (value === undefined) return true
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
  return Object.entries(value).every(([key, items]) => {
    if (key === 'excludeEvidence') return items === undefined || items === true
    const refs = key === 'references' || key === 'detachedMentions'
    if (!refs && key !== 'excludedPins' && key !== 'excludedParents' && key !== 'includedAncestors') return false
    if (items === undefined) return true
    if (!Array.isArray(items)) return false
    for (const item of items) if (!(refs ? validRef(item) : identifier(item))) return false
    return true
  })
}

export function sameRef(a: ContextRef, b: ContextRef): boolean {
  return a.id === b.id && a.nodeId === b.nodeId
}

export function compactContext(context: ContextLinks) {
  const entries = Object.entries(context).filter(([, value]) => Array.isArray(value) ? value.length : value)
  return entries.length ? Object.fromEntries(entries) as ContextLinks : undefined
}

// A new mention of a previously removed target starts attached.
export function contextForMentions(context: ContextLinks | undefined, mentions: Mention[]) {
  if (!context?.detachedMentions) return context
  return compactContext({ ...context, detachedMentions: context.detachedMentions.filter(ref => mentions.some(m => sameRef(ref, m))) })
}

export function isDetached(mention: ContextRef, context?: ContextLinks) {
  return !!context?.detachedMentions?.some(ref => sameRef(ref, mention))
}

export function activeMentions(mentions: Mention[] = [], context?: ContextLinks): Mention[] {
  return mentions.filter(mention => !isDetached(mention, context))
}

export function referenceTargets({ mentions, context }: Step): ContextRef[] {
  const linked = context?.references ?? []
  if (!mentions) return linked
  const active = activeMentions([...(mentions.title ?? []), ...(mentions.instruction ?? [])], context)
  return [...active, ...linked]
}

export function linkedReferences(context: ContextLinks | undefined, docs: CanvasDoc[], projectId: string,
  mentions: Mention[] = []): ResolvedReference[] {
  const references: ResolvedReference[] = []
  const seen: ContextRef[] = [...mentions]
  for (const target of context?.references ?? []) {
    if (seen.some(ref => sameRef(ref, target))) continue
    seen.push(target)
    const reference = resolveReference(target, docs, projectId)
    if (reference) references.push(reference)
  }
  return references
}

// The dispatch prompt and its checkpoint digest must use identical inputs.
export function nodeReferences(node: Step, docs: CanvasDoc[], projectId: string) {
  const included: Mention[] = []
  const mentioned = (['title', 'instruction'] as const).flatMap(field => {
    const mentions = activeMentions(node.mentions?.[field], node.context)
    if (!mentions.length) return []
    included.push(...mentions)
    return resolveMentions({ text: node[field], mentions }, docs, projectId)
      .map(reference => ({ field, ...reference }))
  })
  return [...mentioned, ...linkedReferences(node.context, docs, projectId, included)]
}

export function sendsOutput(context: ContextLinks | undefined, id: string, direct: boolean): boolean {
  return direct ? !context?.excludedParents?.includes(id) : !!context?.includedAncestors?.includes(id)
}

export function selectedPins(pins: ProjectPin[], context?: ContextLinks): ProjectPin[] {
  return pins.filter(pin => !context?.excludedPins?.includes(pin.id))
}
