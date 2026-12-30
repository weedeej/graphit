import { runOrder } from './plan'
import { hasPending, type Graph } from './shared'

export type ChildNeed =
  | { kind: 'source'; producerIds: string[]; reason: string }
  | { kind: 'artifact' | 'runtime'; target: string; producerIds: string[]; reason: string }

export const needsDescription = 'Use source for edits alone. For artifact or runtime, name the project output or capability in target. ' +
  'These declarations tell the consuming task what to verify. They do not trigger a build or grant permissions.'

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0')
}

export function validChildNeeds(value: unknown): value is ChildNeed[] {
  if (!Array.isArray(value)) return false
  for (const need of value) {
    if (!need || typeof need !== 'object' || Object.getPrototypeOf(need) !== Object.prototype) return false
    const keys = ['kind', 'producerIds', 'reason']
    if (need.kind !== 'source') {
      if ((need.kind !== 'artifact' && need.kind !== 'runtime') || !text(need.target)) return false
      keys.push('target')
    }
    if (Object.keys(need).length !== keys.length || !keys.every(key => Object.hasOwn(need, key)) ||
      !text(need.reason) || !Array.isArray(need.producerIds) || !need.producerIds.length) return false
    const seen = new Set<string>()
    for (const id of need.producerIds) {
      if (!text(id) || seen.has(id)) return false
      seen.add(id)
    }
  }
  return true
}

// Review can change which tasks are active without changing the declared links.
export function checkChildNeeds(graph: Graph) {
  if (!graph.nodes.some(node => node.needs !== undefined)) return
  const parents = new Map(graph.nodes.filter(node => node.additionOf === undefined)
    .map(node => [node.id, new Set<string>()]))
  for (const { source, target } of graph.edges) {
    if (source !== target && parents.has(source)) parents.get(target)?.add(source)
  }
  for (const { id, additionOf, needs } of graph.nodes) {
    if (needs === undefined) continue
    if (additionOf !== undefined || !validChildNeeds(needs)) throw new Error('Invalid child needs.')
    if (needs.some(need => need.producerIds.some(producer => !parents.get(id)?.has(producer)))) {
      throw new Error('Each required producer must be a directly connected parent task.')
    }
  }
}

// Only explicit declarations on the run path can be used as inputs.
export function reviewedChildNeeds(graph: Graph, childId: string): ChildNeed[] {
  if (hasPending(graph) || !graph.nodes.find(node => node.id === childId)?.needs?.length) return []
  try {
    checkChildNeeds(graph)
    return runOrder(graph).find(node => node.id === childId)?.needs ?? []
  } catch {
    return []
  }
}
