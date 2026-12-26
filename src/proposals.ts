import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { checkChildNeeds, validChildNeeds } from './child-needs'
import { arrangeGraph } from './layout'
import { inheritedSelection } from './model-preferences'
import { graphOrder } from './plan'
import { hasRestartLanguage } from './restart-prompt'
import { hasPending, type Graph, type ModelSettings, type Step } from './shared'

function fields(value: unknown, required: string[], optional: string[] = []) {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
    !required.every(key => Object.hasOwn(value, key)) ||
    Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error('Invalid canvas proposal fields.')
  }
  return value as Record<string, unknown>
}

function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Canvas proposal fields must contain text.')
  return value.trim()
}

function proposedNeeds(value: unknown) {
  if (!validChildNeeds(value)) throw new Error('Invalid needs on a proposed node.')
  return value.map(need => ({
    ...need, producerIds: need.producerIds.map(text), reason: text(need.reason),
    ...(need.kind !== 'source' && { target: text(need.target) }),
  }))
}

export function proposedGraph(input: unknown): Graph {
  const { title, nodes, edges } = fields(input, ['title', 'nodes', 'edges'])
  if (!Array.isArray(nodes) || !nodes.length || !Array.isArray(edges)) {
    throw new Error('Provide the proposed nodes and connections.')
  }
  // Agent IDs are local references only. Never accept persisted IDs, positions or approval state.
  const graph: Graph = {
    title: text(title),
    nodes: nodes.map(value => {
      const node = fields(value, ['id', 'title', 'instruction'], ['needs'])
      return {
        id: text(node.id), title: text(node.title), instruction: text(node.instruction),
        ...(Object.hasOwn(node, 'needs') && { needs: proposedNeeds(node.needs) }),
        x: 0, y: 0, pending: true,
      }
    }),
    edges: edges.map(value => {
      const edge = fields(value, ['source', 'target'])
      return { source: text(edge.source), target: text(edge.target) }
    }),
  }
  graphOrder(graph)
  checkChildNeeds(graph)
  const targets = new Set(graph.edges.map(edge => edge.target))
  const roots = graph.nodes.filter(node => !targets.has(node.id))
  if (roots.length !== 1) throw new Error('Connect all proposed nodes to a single Start Node.')
  const ids = new Map(graph.nodes.map(node => [node.id, randomUUID()]))
  return arrangeGraph({
    title: graph.title, startId: ids.get(roots[0].id),
    nodes: graph.nodes.map(node => {
      const saved = { ...node, id: ids.get(node.id)! }
      if (node.needs) saved.needs = node.needs.map(need => ({
        ...need, producerIds: need.producerIds.map(id => ids.get(id)!),
      }))
      return saved
    }),
    edges: graph.edges.map(edge => ({ source: ids.get(edge.source)!, target: ids.get(edge.target)! })),
  })
}

// Only developer-authored follow-ups carry result evidence. Keep peer wording
// untrusted through acceptance, rejection and undo of edits to a rejected task.
export function withPeerRestart(step: Step): Step {
  return !step.resultEvidence && !step.pending && hasRestartLanguage(step.instruction)
    ? { ...step, peerRestart: true } : step
}

export function reviewedGraph(graph: Graph, decision: unknown, nodeId?: unknown, settings?: ModelSettings): Graph {
  if (decision !== 'accept' && decision !== 'reject') throw new Error('Invalid review decision.')
  if (nodeId !== undefined && (typeof nodeId !== 'string' || !nodeId.trim())) throw new Error('Invalid node ID.')
  let changed = false
  const nodes = graph.nodes.map((node): Step => {
    if (nodeId !== undefined && node.id !== nodeId) return node
    // A canvas decision covers only outstanding proposals. Reconsider a rejection individually.
    if (!node.pending && !(nodeId !== undefined && node.rejected && decision === 'accept')) return node
    changed = true
    const { pending, rejected, ...task } = node
    if (pending) Object.assign(task, inheritedSelection(settings))
    return withPeerRestart(decision === 'reject' ? { ...task, rejected: true } : task)
  })
  if (!changed) throw new Error('No matching nodes to review.')
  return { ...graph, nodes }
}

// During review, only the content of already reviewed nodes is editable.
function reviewStructure(graph: Graph) {
  const nodes = graph.nodes.map(node => {
    if (node.pending) return node
    const { title, instruction, mentions, context, needs, writeScope, modelSettings, inheritedModelSettings,
      restartApp, peerRestart, ...fixed } = node
    return fixed
  })
  return { ...graph, nodes }
}

export function checkProposalEdit(before: Graph, after: Graph) {
  if (hasPending(before) || hasPending(after)) {
    if (!isDeepStrictEqual(reviewStructure(before), reviewStructure(after))) {
      throw new Error('Review pending nodes before changing the canvas structure.')
    }
  }
  const previous = new Map(before.nodes.map(node => [node.id, node]))
  for (const node of after.nodes) {
    const old = previous.get(node.id)
    if (!old) continue
    if (old.rejected !== node.rejected) throw new Error('Use node review to change a rejection.')
    if (old.peerRestart && !node.peerRestart && hasRestartLanguage(node.instruction)) {
      throw new Error('Remove the proposed restart instruction before clearing its origin.')
    }
  }
}
