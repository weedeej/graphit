import { runOrder } from './plan'
import type { CanvasDoc, PromptRequest, Step } from './shared'

type TaskLine = {
  nodeId: string
  text: string
  kind: 'waiting' | 'running' | 'failed' | 'result' | 'next'
}

function taskName(task: Step) {
  return task.title.trim() || task.instruction.trim().split(/\r?\n/, 1)[0]
}

export function sidebarProgress({ id, graph, progress }: CanvasDoc, prompts: readonly PromptRequest[]) {
  const status = new Map(progress.map(event => [event.nodeId, event.status]))
  let completed = 0, total = 0
  for (const node of graph.nodes) {
    if (node.additionOf !== undefined) continue
    total++
    if (status.get(node.id) === 'completed') completed++
  }

  const order = runOrder(graph)
  const questions = new Set(prompts.filter(request => request.canvasId === id).map(request => request.nodeId))
  const completedOnPath = new Set<string>()
  const waiting: TaskLine[] = [], running: TaskLine[] = [], failed: TaskLine[] = []
  let next: Step | undefined

  for (const task of order) {
    const nodeId = task.id
    const state = status.get(nodeId)
    if (state === 'completed') completedOnPath.add(nodeId)
    else if (questions.has(nodeId)) waiting.push({ nodeId, kind: 'waiting', text: taskName(task) })
    else if (state === 'running') running.push({ nodeId, kind: 'running', text: taskName(task) })
    else if (state === 'failed') failed.push({ nodeId, kind: 'failed', text: taskName(task) })
    else next ??= task
  }

  const lines = [...waiting, ...running, ...failed]
  if (!lines.length) {
    // Even a proposal downstream of a rejected task still needs review.
    const task = order.find(node => node.pending) ?? graph.nodes.find(node => node.pending) ?? next
    if (task) {
      const text = taskName(task)
      if (text) lines.push({ nodeId: task.id, kind: 'next', text })
    } else {
      const result = progress.findLast(event => completedOnPath.has(event.nodeId) && event.output?.trim())
      const text = result?.output?.trim().split(/\r?\n/, 1)[0]
      if (result && text) lines.push({ nodeId: result.nodeId, kind: 'result', text })
    }
  }
  return { completed, total, lines }
}
