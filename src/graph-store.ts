import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { validMentions } from './canvas-mentions'
import { graphOrder } from './plan'
import { cyberAccessPrograms, example, type Graph, type ModelSettings } from './shared'

export function validModelSettings(value: unknown): value is ModelSettings | undefined {
  if (value === undefined) return true
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
  return Object.entries(value).every(([key, setting]) => {
    if (key === 'cyberAccessProgram') return setting === undefined || cyberAccessPrograms.includes(setting)
    return (key === 'provider' || key === 'model' || key === 'effort' || key === 'serviceTier') &&
      (setting === undefined || (typeof setting === 'string' && !!setting.trim()))
  })
}

export function checkGraph(graph: unknown): asserts graph is Graph {
  const value = graph as Partial<Graph> | null
  if (
    typeof value?.title !== 'string' ||
    !Array.isArray(value.nodes) ||
    !Array.isArray(value.edges) ||
    !value.nodes.every((node) =>
      typeof node?.id === 'string' && typeof node.title === 'string' &&
      (node.additionOf === undefined || typeof node.additionOf === 'string') &&
      typeof node.instruction === 'string' && Number.isFinite(node.x) && Number.isFinite(node.y) &&
      validModelSettings(node.modelSettings) && validMentions(node)
    ) ||
    !value.edges.every((edge) => typeof edge?.source === 'string' && typeof edge.target === 'string')
  ) throw new Error('Invalid Graphit graph.')
  graphOrder(value as Graph)
  if (value.startId !== undefined && !value.nodes.some(node =>
    node.id === value.startId && node.additionOf === undefined)) {
    throw new Error('Choose a valid Start Node.')
  }
}

export function loadGraph(profile: string): Graph | null {
  const graphPath = join(profile, 'graph.json')
  try {
    const graph: unknown = JSON.parse(readFileSync(graphPath, 'utf8'))
    checkGraph(graph)
    return graph
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error('Could not open the saved graph at ' + graphPath)
  }
}

export function saveJson(path: string, value: unknown) {
  const temp = path + '.tmp'
  try {
    writeFileSync(temp, JSON.stringify(value))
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
