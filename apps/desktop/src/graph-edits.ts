import { editDraft, validRanges, type Draft } from './canvas-mentions'
import { arrangeGraph, height, width } from './layout'
import { contextForMentions } from './node-context'
import { executionOrder, startNodeId } from './plan'
import { example, hasPending, type CanvasGroupState, type Edge, type Graph, type Step } from './shared'

type GroupEdit =
  | { kind: 'group'; nodeIds: string[] }
  | { kind: 'ungroup'; groupId: string }
  | { kind: 'collapse'; groupId: string; collapsed: boolean }

export type GraphEdit = GroupEdit
  | { kind: 'clean' }
  | { kind: 'restore'; confirm: true }
  | { kind: 'add'; x: number; y: number; title?: string; instruction?: string; port?: { id: string; outgoing: boolean } }
  | { kind: 'edit'; nodeId: string; title?: string; instruction?: string }
  | { kind: 'move'; positions: { nodeId: string; x: number; y: number }[] }
  | { kind: 'remove'; nodeIds: string[] }
  | { kind: 'connect' | 'disconnect'; source: string; target: string }
  | { kind: 'start'; nodeId: string }

export const cardGap = 16
export const stackSpacing = height + 36
export const sameEdge = (a: Edge, b: Edge) => a.source === b.source && a.target === b.target

export function task(graph: Graph, id: string) {
  const node = graph.nodes.find(node => node.id === id)
  if (!node) throw new Error('Node not found on this canvas.')
  if (node.additionOf !== undefined) throw new Error('Choose a task node instead of an addition.')
  return node
}

function selection(nodes: { id: string }[], ids: string[]) {
  const selected = new Set(ids)
  if (!selected.size || selected.size !== ids.length) throw new Error('Choose distinct nodes.')
  if (nodes.filter(node => selected.has(node.id)).length !== selected.size) throw new Error('Node not found on this canvas.')
  return selected
}

export function editGroups(nodes: { id: string }[], groups: CanvasGroupState[], edit: GroupEdit) {
  const present = new Set(nodes.map(node => node.id))
  const active = groups.filter(group => group.ids.filter(id => present.has(id)).length >= 2)
  if (edit.kind === 'group') {
    const selected = selection(nodes, edit.nodeIds)
    const overlaps = (group: CanvasGroupState) => group.ids.some(id => selected.has(id))
    if (selected.size < 2 || active.some(overlaps)) throw new Error('Choose at least two ungrouped nodes.')
    const ids = nodes.filter(node => selected.has(node.id)).map(node => node.id)
    const group = { id: crypto.randomUUID(), ids, collapsed: false }
    // Discard any overlapping frame left behind by deletion, in case undo restores its members.
    return { groups: [...groups.filter(g => !overlaps(g)), group], groupId: group.id }
  }
  if (!active.some(g => g.id === edit.groupId)) throw new Error('Group not found on this canvas.')
  if (edit.kind === 'ungroup') return { groups: groups.filter(g => g.id !== edit.groupId) }
  return { groups: groups.map(g => g.id === edit.groupId ? { ...g, collapsed: edit.collapsed } : g) }
}

export function updateNodeDraft(node: Step, field: 'title' | 'instruction', draft: Draft) {
  return updateNodeText(node, { [field]: draft.text, mentions: { [field]: draft.mentions } })
}

function replaceText(draft: Draft, text: string) {
  // A full-field replacement has no caret. Keep the unchanged prefix and suffix,
  // and let the editor drop any mentions touched by the replacement.
  let start = 0, end = text.length, oldEnd = draft.text.length
  while (start < Math.min(end, oldEnd) && text[start] === draft.text[start]) start++
  while (end > start && oldEnd > start && text[end - 1] === draft.text[oldEnd - 1]) {
    end--
    oldEnd--
  }
  return editDraft(draft, text, end).mentions
}

export function updateNodeText(node: Step, edit: Partial<Pick<Step, 'title' | 'instruction' | 'mentions'>>) {
  if (node.pending) throw new Error('Review this pending node before editing it.')
  const updated = { ...node }
  const mentions = { ...node.mentions }
  for (const field of ['title', 'instruction'] as const) {
    const text = edit[field] ?? node[field]
    const ranges = edit.mentions?.[field]
    if (text === node[field] && ranges === undefined) continue
    if (!validRanges(text, ranges)) throw new Error('Invalid ' + field + ' mention ranges.')
    updated[field] = text
    const next = ranges ?? replaceText({ text: node[field], mentions: mentions[field] ?? [] }, text)
    if (next.length) mentions[field] = next
    else delete mentions[field]
  }
  if (mentions.title || mentions.instruction) updated.mentions = mentions
  else delete updated.mentions
  // A single edit may move a detached target between fields.
  if (node.context?.detachedMentions) {
    updated.context = contextForMentions(node.context, [...(mentions.title ?? []), ...(mentions.instruction ?? [])])
    if (!updated.context) delete updated.context
  }
  return updated
}

export class RequiredProducerError extends Error {
  constructor(readonly childId: string) {
    super('Update this node’s needs before removing the producer or its connection.')
  }
}

function remove(graph: Graph, target: Set<string> | Edge) {
  if (target instanceof Set) {
    for (const node of graph.nodes) {
      if (node.additionOf && target.has(node.additionOf)) target.add(node.id)
    }
  }
  const next = {
    ...graph,
    nodes: target instanceof Set ? graph.nodes.filter(n => !target.has(n.id)) : graph.nodes,
    edges: graph.edges.filter(e => target instanceof Set
      ? !target.has(e.source) && !target.has(e.target)
      : !sameEdge(e, target)),
  }
  const child = next.nodes.find(node => node.needs?.some(need => target instanceof Set
    ? need.producerIds.some(id => target.has(id))
    : node.id === target.target && need.producerIds.includes(target.source)))
  if (child) throw new RequiredProducerError(child.id)
  if (next.startId && target instanceof Set && target.has(next.startId)) delete next.startId
  return next
}

function checkPosition({ x, y }: { x: number; y: number }) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Provide finite canvas coordinates.')
}

export function editGraph(graph: Graph, groups: CanvasGroupState[], edit: GraphEdit): {
  graph: Graph; groups?: CanvasGroupState[]; nodeId?: string; groupId?: string
} {
  if (edit.kind === 'group' || edit.kind === 'ungroup' || edit.kind === 'collapse') {
    return { graph, ...editGroups(graph.nodes, groups, edit) }
  }
  if (edit.kind === 'edit') {
    if (edit.title === undefined && edit.instruction === undefined) throw new Error('Provide a title or instructions.')
    const updated = updateNodeText(task(graph, edit.nodeId), { title: edit.title, instruction: edit.instruction })
    return { graph: { ...graph, nodes: graph.nodes.map(node => node.id === edit.nodeId ? updated : node) } }
  }
  if (hasPending(graph)) throw new Error('Review pending nodes before changing the canvas structure.')
  switch (edit.kind) {
    case 'clean':
      if (graph.nodes.length < 2) throw new Error('Choose a graph with multiple nodes.')
      return { graph: arrangeGraph(graph) }
    case 'restore':
      if (edit.confirm !== true) throw new Error('Confirm replacement with the example.')
      return { graph: graph.modelSettings ? { ...example, modelSettings: graph.modelSettings } : example }
    case 'add': {
      checkPosition(edit)
      const { x, port, title = '', instruction = '' } = edit
      let y = edit.y
      while (graph.nodes.some(n => Math.abs(n.x - x) < width + cardGap && Math.abs(n.y - y) < height + cardGap)) {
        if (y + stackSpacing === y) throw new Error('Choose another position for this node.')
        y += stackSpacing
      }
      const id = crypto.randomUUID()
      const step = { id, title, instruction, x: Math.round(x), y: Math.round(y) }
      const edges = [...graph.edges]
      if (port) {
        task(graph, port.id)
        edges.push(port.outgoing ? { source: port.id, target: id } : { source: id, target: port.id })
      }
      return { graph: { ...graph, nodes: [...graph.nodes, step], edges, startId: startNodeId(graph) ?? id }, nodeId: id }
    }
    case 'move': {
      selection(graph.nodes, edit.positions.map(p => p.nodeId))
      const positions = new Map(edit.positions.map(p => {
        checkPosition(p)
        return [p.nodeId, { x: p.x, y: p.y }]
      }))
      const nodes = graph.nodes.map(n => positions.has(n.id) ? { ...n, ...positions.get(n.id) } : n)
      return { graph: { ...graph, nodes } }
    }
    case 'remove':
      return { graph: remove(graph, selection(graph.nodes, edit.nodeIds)) }
    case 'start': {
      const node = task(graph, edit.nodeId)
      if (node.rejected) throw new Error('Accept this node before choosing it as the Start Node.')
      return { graph: { ...graph, startId: node.id } }
    }
    case 'connect':
    case 'disconnect': {
      const { source, target } = edit
      task(graph, source)
      task(graph, target)
      const exists = graph.edges.some(e => sameEdge(e, edit))
      if (edit.kind === 'disconnect') {
        if (!exists) throw new Error('Connection not found on this canvas.')
        return { graph: remove(graph, edit) }
      }
      if (exists) throw new Error('Remove the duplicate connection.')
      // Wiring a disconnected task into a legacy graph must not move its implicit start.
      const next = { ...graph, startId: startNodeId(graph), edges: [...graph.edges, { source, target }] }
      try {
        executionOrder(next)
      } catch {
        throw new Error('This connection would create a cycle.')
      }
      return { graph: next }
    }
  }
}
