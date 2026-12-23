import { runNode } from './codex'
import { executionOrder, taskGraph } from './plan'
import type { Access, Graph, Progress } from './shared'

export async function runGraph(
  graph: Graph,
  workspace: string,
  access: Access,
  emit: (event: Progress) => void,
  signal: AbortSignal,
): Promise<void> {
  if (access !== 'read-only' && access !== 'workspace-write') throw new Error('Choose a valid access mode.')
  const order = executionOrder(graph)
  if (!order.length) throw new Error('Add a node before running the graph.')
  const empty = order.find(node => !node.instruction.trim())
  if (empty) throw new Error('Add instructions to ' + (empty.title.trim() || 'the untitled node') + ' before running.')

  const { edges } = taskGraph(graph)
  const outputs = new Map<string, string>()
  const ancestors = new Map<string, Set<string>>()
  for (const node of order) {
    const nodeId = node.id
    const parents = edges.filter(edge => edge.target === nodeId).map(edge => edge.source)
    const upstream = new Set(parents)
    for (const parent of parents) {
      for (const ancestor of ancestors.get(parent)!) upstream.add(ancestor)
    }
    ancestors.set(nodeId, upstream)
    const prompt = JSON.stringify({
      graph: graph.title,
      currentNode: { title: node.title, instruction: node.instruction },
      otherUserNodes: order.filter(step => step.id !== nodeId).map(({ title, instruction }) => ({ title, instruction })),
      upstream: order.filter(step => upstream.has(step.id)).map(({ id, title }) => ({
        title, direct: parents.includes(id), output: outputs.get(id),
      })),
    })
    emit({ nodeId, status: 'running' })
    try {
      const result = await runNode(workspace, access, prompt, signal)
      signal.throwIfAborted()
      emit({ ...result, nodeId })
      if (result.status === 'failed') return
      outputs.set(nodeId, result.output)
    } catch (error) {
      emit(signal.aborted
        ? { nodeId, status: 'stopped' }
        : { nodeId, status: 'failed', output: error instanceof Error ? error.message : String(error) })
      return
    }
  }
}
