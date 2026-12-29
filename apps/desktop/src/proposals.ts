import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { checkChildNeeds, validChildNeeds } from './child-needs'
import { arrangeGraph } from './layout'
import { graphOrder } from './plan'
import { hasPending, type Graph, type Step } from './shared'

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

export function proposedGraph(input: unknown, source: 'agent' | 'developer' = 'agent'): Graph {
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
        ...(source === 'agent' && { agentCreated: true }),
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

export function reviewedGraph(graph: Graph, decision: unknown, nodeId?: unknown): Graph {
  if (decision !== 'accept' && decision !== 'reject') throw new Error('Invalid review decision.')
  if (nodeId !== undefined && (typeof nodeId !== 'string' || !nodeId.trim())) throw new Error('Invalid node ID.')
  let changed = false
  const nodes = graph.nodes.map((node): Step => {
    if (nodeId !== undefined && node.id !== nodeId) return node
    // A canvas decision covers only outstanding proposals. Reconsider a rejection individually.
    if (!node.pending && !(nodeId !== undefined && node.rejected && decision === 'accept')) return node
    changed = true
    const { pending, rejected, ...task } = node
    return decision === 'reject' ? { ...task, rejected: true } : task
  })
  if (!changed) throw new Error('No matching nodes to review.')
  return { ...graph, nodes }
}

// Pending nodes allow text edits and the mention ranges of each edited field.
function reviewStructure({ modelSettings, ...graph }: Graph, other: Graph) {
  const nodes = graph.nodes.map(({ title, instruction, mentions, ...node }, index) => {
    if (node.pending) {
      const locked = { ...mentions }
      if (title !== other.nodes[index]?.title) delete locked.title
      if (instruction !== other.nodes[index]?.instruction) delete locked.instruction
      return { ...node, mentions: locked }
    }
    const { context, needs, modelSettings, inheritedModelSettings, ...fixed } = node
    return fixed
  })
  return { ...graph, nodes }
}

export function checkProposalEdit(before: Graph, after: Graph) {
  if (hasPending(before) || hasPending(after)) {
    if (!isDeepStrictEqual(reviewStructure(before, after), reviewStructure(after, before))) {
      throw new Error('Review pending nodes before changing the canvas structure.')
    }
  }
  const previous = new Map(before.nodes.map(node => [node.id, node]))
  for (const node of after.nodes) {
    const old = previous.get(node.id)
    if (!old) continue
    if (old.rejected !== node.rejected) throw new Error('Use node review to change a rejection.')
  }
}
