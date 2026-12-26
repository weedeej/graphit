import { createHash } from 'node:crypto'
import { resolveMentions } from './canvas-mentions'
import type { CanvasDoc, Step } from './shared'

// Resolve the same project-scoped inputs as the runner. Save only their digest,
// so a mention cannot copy another canvas's outputs into this canvas on disk.
export function referenceKey(node: Step, canvas: CanvasDoc, docs: CanvasDoc[]): string | undefined {
  if (!node.mentions?.title?.length && !node.mentions?.instruction?.length) return
  // During an edit the library still contains the previous graph.
  const canvases = docs.map(doc => doc.id === canvas.id ? canvas : doc)
  const references = (['title', 'instruction'] as const).flatMap(field => {
    const mentions = node.mentions?.[field] ?? []
    return resolveMentions({ text: node[field], mentions }, canvases, canvas.projectId)
  })
  const inputs = references.map(ref => {
    const { id } = ref
    if ('node' in ref) {
      if (id === canvas.id && ref.node.id === node.id) return { id, nodeId: node.id }
      return { id, node: ref.node }
    }
    // A run advances its own canvas and can add cards as it goes. Neither
    // should make a task that mentions the canvas invalidate itself.
    const progress = new Map(id === canvas.id ? [] : ref.progress.map(p => [p.nodeId, p]))
    const nodes = ref.nodes.filter(n => !('additionOf' in n && n.additionOf !== undefined))
    const tasks = new Set(nodes.map(n => n.id))
    return {
      id, startId: ref.startId,
      nodes: nodes.map(n => ({ ...n, result: progress.get(n.id) })),
      edges: ref.edges.filter(edge => tasks.has(edge.target)),
    }
  })
  return createHash('sha256').update(JSON.stringify(inputs)).digest('hex')
}
