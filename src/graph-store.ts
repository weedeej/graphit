import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { validMentions } from './canvas-mentions'
import { checkChildNeeds } from './child-needs'
import { validContext } from './node-context'
import { graphOrder } from './plan'
import { validResultEvidence } from './result-evidence'
import { example, validModelSettings, type Graph } from './shared'

export { validModelSettings }

export function checkGraph(graph: unknown): asserts graph is Graph {
  const value = graph as Partial<Graph> | null
  if (
    typeof value?.title !== 'string' ||
    !Array.isArray(value.nodes) ||
    !Array.isArray(value.edges) ||
    !value.nodes.every((node) =>
      typeof node?.id === 'string' && typeof node.title === 'string' &&
      (node.additionOf === undefined || typeof node.additionOf === 'string') &&
      (node.context === undefined || (node.additionOf === undefined && validContext(node.context))) &&
      (node.resultEvidence === undefined || (node.additionOf === undefined && validResultEvidence(node.resultEvidence))) &&
      (node.pending === undefined || (node.pending === true && node.additionOf === undefined && !node.rejected)) &&
      (node.rejected === undefined || (node.rejected === true && node.additionOf === undefined)) &&
      (node.restartApp === undefined || (typeof node.restartApp === 'boolean' &&
        node.additionOf === undefined && !node.pending && !node.rejected)) &&
      (node.peerRestart === undefined || (node.peerRestart === true && node.additionOf === undefined && !node.pending)) &&
      typeof node.instruction === 'string' && Number.isFinite(node.x) && Number.isFinite(node.y) &&
      validModelSettings(node.modelSettings) && validMentions(node) &&
      (node.inheritedModelSettings === null || validModelSettings(node.inheritedModelSettings))
    ) ||
    !value.edges.every((edge) => typeof edge?.source === 'string' && typeof edge.target === 'string')
  ) throw new Error('Invalid Graphit graph.')
  graphOrder(value as Graph)
  checkChildNeeds(value as Graph)
  if (value.startId !== undefined && !value.nodes.some(node =>
    node.id === value.startId && node.additionOf === undefined)) {
    throw new Error('Choose a valid Start Node.')
  }
}

// Drop obsolete node fields from disk before editing or resuming a saved graph.
export function discardLegacyWriteScopes(graph: Graph) {
  for (const node of graph.nodes) {
    if ('writeScope' in node) delete node.writeScope
  }
}

export function loadGraph(profile: string): Graph | null {
  const graphPath = join(profile, 'graph.json')
  try {
    const graph: unknown = JSON.parse(readFileSync(graphPath, 'utf8'))
    checkGraph(graph)
    discardLegacyWriteScopes(graph)
    return graph
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error('Could not open the saved graph at ' + graphPath)
  }
}

export function saveJson(path: string, value: unknown) {
  const temp = path + '.tmp'
  // Only the main process writes here. Discard interrupted writes without
  // ever truncating a leftover link to a committed file.
  rmSync(temp, { force: true })
  try {
    writeFileSync(temp, JSON.stringify(value), { flag: 'wx', flush: true })
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

export function saveGraph(profile: string, graph: unknown) {
  checkGraph(graph)
  const previous = loadGraph(profile) ?? example
  if (isDeepStrictEqual(previous, graph)) return

  withSnapshot(profile, previous, () => saveJson(join(profile, 'graph.json'), graph))
}

export function withSnapshot(profile: string, previous: Graph, write: () => void) {
  const versions = join(profile, 'versions')
  mkdirSync(versions, { recursive: true })
  // Saves run synchronously in the single main process. Keep same-tick edits in order.
  let time = Date.now()
  let snapshot: string
  do {
    const name = new Date(time++).toISOString().replaceAll(':', '-')
    snapshot = join(versions, name + '.json')
  } while (existsSync(snapshot))

  saveJson(snapshot, previous)
  try {
    write()
  } catch (error) {
    rmSync(snapshot, { force: true })
    throw error
  }
}
