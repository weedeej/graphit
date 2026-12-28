import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { validMentions } from './canvas-mentions'
import { checkChildNeeds } from './child-needs'
import { validContext } from './node-context'
import { graphOrder } from './plan'
import { validResultEvidence } from './result-evidence'
import { validModelPreferences, validModelSettings, type Graph } from './shared'

export { validModelSettings }

export function checkGraph(graph: unknown): asserts graph is Graph {
  const value = graph as Partial<Graph> | null
  if (
    typeof value?.title !== 'string' ||
    !validModelPreferences({ lastCanvas: value.modelSettings }) ||
    !Array.isArray(value.nodes) ||
    !Array.isArray(value.edges) ||
    !value.nodes.every((node) =>
      typeof node?.id === 'string' && typeof node.title === 'string' &&
      (node.agentCreated === undefined || node.agentCreated === true) &&
      (node.additionOf === undefined || typeof node.additionOf === 'string') &&
      (node.context === undefined || (node.additionOf === undefined && validContext(node.context))) &&
      (node.resultEvidence === undefined || (node.additionOf === undefined && validResultEvidence(node.resultEvidence))) &&
      (node.pending === undefined || (node.pending === true && node.additionOf === undefined && !node.rejected)) &&
      (node.rejected === undefined || (node.rejected === true && node.additionOf === undefined)) &&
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

// Older saves kept the model chosen by a text rule next to the original
// selection. Restore that selection only within the same provider.
export function migrateSavedGraph(graph: Graph) {
  let changed = false
  for (const node of graph.nodes) {
    if ('writeScope' in node) {
      delete node.writeScope
      changed = true
    }
    if ('restartApp' in node) {
      delete node.restartApp
      changed = true
    }
    if ('peerRestart' in node) {
      delete node.peerRestart
      changed = true
    }
    // Only outstanding reviews identify old agent proposals. Developer follow-ups carry evidence.
    const legacyProposal = (node.pending || node.rejected) && !node.resultEvidence && !node.agentCreated
    if (legacyProposal) {
      node.agentCreated = true
      changed = true
    }
    const inherited = node.inheritedModelSettings
    if (inherited === undefined || (!legacyProposal && isDeepStrictEqual(node.modelSettings, inherited))) continue
    if (node.modelSettings?.provider !== inherited?.provider) {
      delete node.inheritedModelSettings
    } else if (inherited === null || legacyProposal) {
      delete node.modelSettings
      delete node.inheritedModelSettings
    } else {
      node.modelSettings = inherited
    }
    changed = true
  }
  return changed
}

export function loadGraph(profile: string): Graph | null {
  const graphPath = join(profile, 'graph.json')
  try {
    const graph: unknown = JSON.parse(readFileSync(graphPath, 'utf8'))
    checkGraph(graph)
    migrateSavedGraph(graph)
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
  const previous = loadGraph(profile)
  if (isDeepStrictEqual(previous, graph)) return

  const write = () => saveJson(join(profile, 'graph.json'), graph)
  if (previous) withSnapshot(profile, previous, write)
  else {
    mkdirSync(profile, { recursive: true })
    write()
  }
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
