import { runOrder } from './plan'
import type { CanvasDoc, UsageAttempt } from './shared'
import { estimateUsd, validCount } from './usage-pricing'

export type UsageSummary = {
  inputTokens?: number
  cachedInputTokens?: number
  outputTokens?: number
  totalTokens?: number
  estimatedUsd?: number
}

// Snapshots are cumulative within an attempt. A final status may omit earlier counts.
export function uniqueAttempts(attempts: UsageAttempt[]): UsageAttempt[] {
  const byId = new Map<string, UsageAttempt>()
  for (const attempt of attempts) {
    const previous = byId.get(attempt.attemptId)
    byId.set(attempt.attemptId, previous ? { ...previous, ...attempt } : attempt)
  }
  return [...byId.values()]
}

function sum(values: (number | undefined)[], valid: (n: number) => boolean = validCount) {
  if (!values.length) return
  let total = 0
  for (const value of values) {
    if (value === undefined || !valid(value)) return
    total += value
  }
  return valid(total) ? total : undefined
}

export function summarizeUsage(attempts: UsageAttempt[]): UsageSummary {
  const records = uniqueAttempts(attempts)
  const inputTokens = sum(records.map(a => a.inputTokens))
  const outputTokens = sum(records.map(a => a.outputTokens))
  const cachedInputTokens = sum(records.map(({ inputTokens, cachedInputTokens }) => {
    if (validCount(inputTokens) && validCount(cachedInputTokens) && cachedInputTokens > inputTokens) return
    return cachedInputTokens
  }))
  return {
    inputTokens, cachedInputTokens, outputTokens,
    totalTokens: sum([inputTokens, outputTokens]),
    estimatedUsd: sum(records.map(estimateUsd), Number.isFinite),
  }
}

export function chatUsage(turns: { usageAttempts?: UsageAttempt[] }[]) {
  const groups = turns.map(turn => uniqueAttempts(turn.usageAttempts ?? []))
  const complete = groups.every(attempts => attempts.length > 0)
  return { groups, total: complete ? groups.flat() : [] }
}

export function nodeUsage(doc: CanvasDoc, nodeId: string) {
  const records = uniqueAttempts(doc.usageAttempts ?? [])
  const recorded = new Set(records.map(a => a.nodeId))
  const paths = new Map(runOrder(doc.graph).map(({ id }) =>
    [id, { upstream: new Set<string>(), downstream: new Set<string>() }]))
  for (const { source, target } of doc.graph.edges) {
    const from = paths.get(source)
    const to = paths.get(target)
    if (!from || !to) continue
    from.downstream.add(target)
    to.upstream.add(source)
  }

  function branch(direction: 'upstream' | 'downstream') {
    const ids = new Set([nodeId])
    for (const id of ids) {
      for (const next of paths.get(id)?.[direction] ?? []) ids.add(next)
    }
    if (ids.size === 1) return
    // Older checkpoints can predate usage recording. Never present a partial sum as the branch total.
    if (doc.progress.some(p => ids.has(p.nodeId) && !recorded.has(p.nodeId))) return []
    return records.filter(a => ids.has(a.nodeId))
  }

  // A task can still have history after a change to Start disconnects its path.
  const task = doc.graph.nodes.some(n => n.id === nodeId && n.additionOf === undefined)
  return {
    attempts: task ? records.filter(a => a.nodeId === nodeId) : [],
    upstream: branch('upstream'),
    downstream: branch('downstream'),
  }
}
