import type { ModelUsage, TokenCounts, UsageSnapshot } from './shared'

const counters = ['inputTokens', 'cachedInputTokens', 'outputTokens'] as const

function delta(totals: TokenCounts, baseline: TokenCounts) {
  const counts: TokenCounts = {}
  for (const key of counters) {
    const count = totals[key]
    const start = baseline[key]
    if (count !== undefined && start !== undefined) counts[key] = count - start
  }
  return counts
}

// Codex reports thread totals. Its "last" field covers only one request within the turn.
export function trackUsage({ baseline, model, provider, onUsage }: {
  baseline: TokenCounts
  model?: string
  provider?: string
  onUsage?: (usage: UsageSnapshot) => void
}) {
  const totals: TokenCounts = {}
  const prior: ModelUsage[] = []
  let routeStart = baseline
  let routeTotals: TokenCounts = {}

  function current(): ModelUsage {
    return { model, ...delta(routeTotals, routeStart) }
  }

  function report() {
    onUsage?.({ model, provider, ...delta(totals, baseline),
      ...(prior.length > 0 && { modelUsage: [...prior, current()] }) })
  }

  report()
  return {
    totals,
    reroute(next: string) {
      if (next === model) return
      if (counters.some(key => routeTotals[key] !== undefined)) {
        prior.push(current())
        // Missing counters at the boundary cannot be attributed to either model.
        routeStart = routeTotals
        routeTotals = {}
      }
      model = next
      report()
    },
    update(total?: TokenCounts) {
      let changed = false
      for (const key of counters) {
        const count = total?.[key]
        if (count === undefined || !Number.isSafeInteger(count) || count < (totals[key] ?? baseline[key] ?? 0)) continue
        if (routeTotals[key] !== count && (baseline[key] !== undefined || routeStart[key] !== undefined)) changed = true
        totals[key] = routeTotals[key] = count
      }
      if (changed) report()
    },
  }
}
