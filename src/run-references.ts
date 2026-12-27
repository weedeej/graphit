import { createHash } from 'node:crypto'
import { nodeReferences, referenceTargets } from './node-context'
import type { CanvasDoc, Step } from './shared'

const checkpointPrefix = 'v2:'

// Resolve the same project-scoped inputs as the runner. Save only their digest,
// so a mention cannot copy another canvas's outputs into this canvas on disk.
export function referenceKey(node: Step, canvas: CanvasDoc, docs: CanvasDoc[], mode: 'checkpoint' | 'full' = 'checkpoint') {
  if (!referenceTargets(node).length) return
  // During an edit the library still contains the previous graph.
  const canvases = docs.map(doc => doc.id === canvas.id ? canvas : doc)
  const references = nodeReferences(node, canvases, canvas.projectId)
  // Restart signatures and older checkpoints include the original node labels.
  const source = <T extends { title: string }>(n: T) => mode === 'full' ? n : { ...n, title: undefined }
  const inputs = references.map(ref => {
    const { id } = ref
    if ('node' in ref) {
      if (id === canvas.id && ref.node.id === node.id) return { id, nodeId: node.id }
      return { id, node: source(ref.node) }
    }
    // A run advances its own canvas and can add cards as it goes. Neither
    // should make a task that mentions the canvas invalidate itself.
    const progress = new Map(id === canvas.id ? [] : ref.progress.map(p => [p.nodeId, p]))
    const nodes = ref.nodes.filter(n => !('additionOf' in n && n.additionOf !== undefined))
    const tasks = new Set(nodes.map(n => n.id))
    return {
      id, startId: ref.startId,
      nodes: nodes.map(n => ({ ...source(n), result: progress.get(n.id) })),
      edges: ref.edges.filter(edge => tasks.has(edge.target)),
    }
  })
  const digest = createHash('sha256').update(JSON.stringify(inputs)).digest('hex')
  return mode === 'full' ? digest : checkpointPrefix + digest
}

// Upgrade only matching snapshots. Recovery still rejects changed or missing inputs.
export function migrateReferenceKeys(canvas: CanvasDoc, docs: CanvasDoc[]) {
  let changed = false
  for (const state of canvas.run?.nodes ?? []) {
    const key = state.referenceKey
    if (typeof key !== 'string' || key.startsWith(checkpointPrefix)) continue
    const node = canvas.graph.nodes.find(n => n.id === state.nodeId)
    if (!node || key !== referenceKey(node, canvas, docs, 'full')) continue
    state.referenceKey = referenceKey(node, canvas, docs)
    changed = true
  }
  return changed
}
