import { checkChildNeeds, type ChildNeed } from './child-needs'
import { task, updateNodeText } from './graph-edits'
import {
  compactContext, isDetached, sameRef, selectedPins, sendsOutput, validContext, type ContextLinks, type ContextRef,
} from './node-context'
import { runPath, upstreamOf } from './plan'
import { pinsFor } from './project-pins'
import type { CanvasDoc, Graph, Project, Step } from './shared'

type ContextPatch = Omit<ContextLinks, 'excludeEvidence'> & { excludeEvidence?: boolean }
export type NodeInputPatch = Partial<Pick<Step, 'title' | 'instruction' | 'mentions' | 'needs'>> & {
  context?: ContextPatch | null
}

export function referenceChoices<T extends CanvasDoc>(
  documents: T[], projectId: string, canvasId: string, excludeNodeId?: string,
) {
  return documents.filter(doc => doc.projectId === projectId).map(doc => ({
    doc,
    nodes: doc.id === canvasId && excludeNodeId !== undefined
      ? doc.graph.nodes.filter(node => node.id !== excludeNodeId) : doc.graph.nodes,
  }))
}

// Needs follow declared edges, even when the Start Node or review decisions
// currently leave a producer outside the run. Output choices follow the run.
export function producerNodes(graph: Graph, child: string) {
  const incoming = new Set(graph.edges.filter(edge => edge.target === child).map(edge => edge.source))
  return graph.nodes.filter(node => incoming.has(node.id) && node.additionOf === undefined)
}

export function outputChoices(graph: Graph, node: Step) {
  const path = runPath(graph)
  const parents = path.parents.get(node.id)
  const upstream = upstreamOf(path.order, path.parents).get(node.id)
  const outputs = new Map<string, { nodeId: string; direct: boolean; included: boolean }>()
  if (!parents || !upstream) return outputs
  for (const { id } of graph.nodes) {
    if (!upstream.has(id)) continue
    const direct = parents.has(id)
    outputs.set(id, { nodeId: id, direct, included: sendsOutput(node.context, id, direct) })
  }
  return outputs
}

export function pinChoices(project: Pick<Project, 'pins'>, canvasId?: string, nodeId?: string, context?: ContextLinks) {
  const applicable = pinsFor(project, canvasId, nodeId)
  const included = new Set(selectedPins(applicable, context))
  return applicable.map(pin => ({ ...pin, included: included.has(pin) }))
}

export function readNodeInputs(doc: CanvasDoc, nodeId: string, project: Project) {
  if (doc.projectId !== project.id) throw new Error('Unknown canvas.')
  const node = task(doc.graph, nodeId)
  return {
    projectId: project.id, canvasId: doc.id, nodeId, title: node.title, instruction: node.instruction,
    context: node.context ?? {}, mentions: node.mentions ?? {}, needs: node.needs ?? [],
    outputs: [...outputChoices(doc.graph, node).values()],
    producerIds: producerNodes(doc.graph, node.id).map(producer => producer.id),
    pins: pinChoices(project, doc.id, node.id, node.context), resultEvidence: node.resultEvidence ?? null,
  }
}

export function updateNodeNeeds(node: Step, needs: ChildNeed[]) {
  const next: Step = { ...node, needs }
  if (!needs.length) delete next.needs
  return next
}

export function updateNodeContext(node: Step, context?: ContextLinks) {
  const next = { ...node, context }
  if (!context) delete next.context
  return next
}

function applyContext(node: Step, patch: ContextPatch | null) {
  if (node.rejected) throw new Error('Accept this node before editing its context.')
  if (patch === null) return updateNodeContext(node)
  const context = { ...node.context, ...patch }
  if (context.excludeEvidence === false) delete context.excludeEvidence
  if (!validContext(context)) throw new Error('Invalid node context.')
  distinctRefs(patch.references)
  distinctRefs(patch.detachedMentions)
  if (patch.references?.some(ref => isDetached(ref, context))) {
    throw new Error('A reference cannot be linked and detached at the same time.')
  }
  if (patch.detachedMentions) {
    const mentions = [...(node.mentions?.title ?? []), ...(node.mentions?.instruction ?? [])]
    if (patch.detachedMentions.some(target => !mentions.some(ref => sameRef(ref, target)))) {
      throw new Error('Only a mention in the title or instructions can be detached.')
    }
    // Detaching a mention also removes any prior visual link to its snapshot.
    context.references = context.references?.filter(ref => !isDetached(ref, context))
  }
  if (patch.excludeEvidence && !node.context?.excludeEvidence && !node.resultEvidence) {
    throw new Error('This node has no result evidence.')
  }
  return updateNodeContext(node, compactContext(context))
}

function distinctRefs(refs: ContextRef[] = []) {
  const keys = refs.map(ref => JSON.stringify([ref.id, ref.nodeId]))
  if (new Set(keys).size !== keys.length) throw new Error('Choose distinct references.')
}

// A removed node, retired pin or changed run path can leave saved selections
// unavailable. Keep them editable without offering them as new choices.
function checkReferences(doc: CanvasDoc, before: Step, node: Step, patch: NodeInputPatch, documents: CanvasDoc[]) {
  const context = patch.context
  const added = (context?.references ?? []).filter(target =>
    !before.context?.references?.some(ref => sameRef(target, ref)))
  for (const field of ['title', 'instruction'] as const) {
    for (const target of node.mentions?.[field] ?? []) {
      const reconnect = context?.detachedMentions && isDetached(target, before.context) && !isDetached(target, node.context)
      if (reconnect || (patch.mentions?.[field] && !before.mentions?.[field]?.some(ref => sameRef(target, ref)))) {
        added.push(target)
      }
    }
  }
  if (!added.length) return
  const choices = referenceChoices(documents, doc.projectId, doc.id, node.id)
  for (const { id, nodeId } of added) {
    const source = choices.find(choice => choice.doc.id === id)
    if (!source || (nodeId !== undefined && !source.nodes.some(item => item.id === nodeId))) {
      throw new Error('Choose an available canvas or another node in this project.')
    }
  }
}

function checkSelections(doc: CanvasDoc, before: Step, node: Step, context: ContextPatch, project: Project) {
  function added(key: 'excludedPins' | 'excludedParents' | 'includedAncestors') {
    const ids = context[key] ?? []
    if (new Set(ids).size !== ids.length) throw new Error('Choose distinct context inputs.')
    return ids.filter(id => !before.context?.[key]?.includes(id))
  }
  const excludedPins = added('excludedPins')
  if (excludedPins.length) {
    const pins = pinsFor(project, doc.id, node.id)
    if (excludedPins.some(id => !pins.some(pin => pin.id === id))) throw new Error('Choose a pin available to this node.')
  }
  const parents = added('excludedParents')
  const ancestors = added('includedAncestors')
  if (!parents.length && !ancestors.length) return
  const outputs = outputChoices(doc.graph, node)
  if (parents.some(id => !outputs.get(id)?.direct)) throw new Error('Choose a direct parent on the run path.')
  if (ancestors.some(id => outputs.get(id)?.direct !== false)) {
    throw new Error('Choose an earlier ancestor on the run path.')
  }
}

export function editNodeInputs(doc: CanvasDoc, nodeId: string, patch: NodeInputPatch, project: Project,
  documents: CanvasDoc[]): Graph {
  if (doc.projectId !== project.id) throw new Error('Unknown canvas.')
  const before = task(doc.graph, nodeId)
  if (before.pending && (patch.context !== undefined || patch.needs !== undefined)) {
    throw new Error('Review this pending node before editing its context or needs.')
  }
  const text = patch.title !== undefined || patch.instruction !== undefined ||
    patch.mentions?.title !== undefined || patch.mentions?.instruction !== undefined
  const context = patch.context && !Object.keys(patch.context).length ? undefined : patch.context
  if (!text && context === undefined && patch.needs === undefined) throw new Error('Provide a node input to change.')
  let node = text ? updateNodeText(before, patch) : before
  if (patch.needs !== undefined) node = updateNodeNeeds(node, patch.needs)
  if (context !== undefined) node = applyContext(node, context)
  const graph = { ...doc.graph, nodes: doc.graph.nodes.map(item => item === before ? node : item) }
  if (patch.needs !== undefined) checkChildNeeds(graph)
  checkReferences(doc, before, node, patch, documents)
  if (context) checkSelections({ ...doc, graph }, before, node, context, project)
  return graph
}
