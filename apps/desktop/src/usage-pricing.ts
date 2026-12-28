import type { UsageAttempt } from './shared'

// Standard API list prices in USD per million tokens, verified 2026-12-26.
// https://developers.openai.com/api/docs/pricing.md
// Older models use their individual pages at https://developers.openai.com/api/docs/models/<model-id>
// e.g. https://developers.openai.com/api/docs/models/gpt-5.3-codex
const shortContext = 272_000
const rates = new Map<string, [input: number, cached: number, output: number, shortLimit?: number]>([
  ['gpt-6.3-astra', [8, 0.4, 40, shortContext]],
  ['gpt-6.2-astra', [8, 0.4, 40, shortContext]],
  ['gpt-6.2-sol', [2, 0.1, 10, shortContext]],
  ['gpt-6.1-sol', [2, 0.1, 10, shortContext]],
  ['gpt-6.1-terra', [1, 0.05, 5, shortContext]],
  ['gpt-6-astra', [10, 1, 50, shortContext]],
  ['gpt-6-sol', [2, 0.2, 10, shortContext]],
  ['gpt-6-luna', [0.1, 0.01, 0.5, shortContext]],
  ['gpt-5.6-sol', [5, 0.5, 30, shortContext]],
  ['gpt-5.6-terra', [2, 0.2, 12, shortContext]],
  ['gpt-5.6-luna', [0.2, 0.02, 1.2, shortContext]],
  ['gpt-5.5', [5, 0.5, 30, shortContext]],
  ['gpt-5.4', [2.5, 0.25, 15, shortContext]],
  ['gpt-5.4-mini', [0.75, 0.075, 4.5]],
  ['gpt-5.4-nano', [0.2, 0.02, 1.25]],
  ['gpt-5.3-codex', [1.75, 0.175, 14]],
  ['gpt-5.2-codex', [1.75, 0.175, 14]],
  ['gpt-5.2', [1.75, 0.175, 14]],
  ['gpt-5.1-codex-max', [1.25, 0.125, 10]],
  ['gpt-5.1-codex-mini', [0.25, 0.025, 2]],
  ['gpt-5.1-codex', [1.25, 0.125, 10]],
  ['gpt-5.1', [1.25, 0.125, 10]],
  ['gpt-5-codex', [1.25, 0.125, 10]],
  ['gpt-5', [1.25, 0.125, 10]],
  ['gpt-4.1', [2, 0.5, 8]],
  ['gpt-4.1-mini', [0.4, 0.1, 1.6]],
  ['gpt-4o', [2.5, 1.25, 10]],
  ['gpt-4o-mini', [0.15, 0.075, 0.6]],
])

export function validCount(value?: number): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
}

export function estimateUsd(attempt: UsageAttempt): number | undefined {
  const { provider, modelUsage = [attempt] } = attempt
  if (provider !== 'openai' || !Array.isArray(modelUsage) || !modelUsage.length) return
  let { inputTokens, cachedInputTokens, outputTokens } = attempt
  if (!validCount(inputTokens) || !validCount(cachedInputTokens) || !validCount(outputTokens)) return

  let cost = 0
  for (const part of modelUsage) {
    if (!part?.model) return
    const rate = rates.get(part.model)
    if (!rate || !validCount(part.inputTokens) || !validCount(part.cachedInputTokens) ||
        !validCount(part.outputTokens) || part.cachedInputTokens > part.inputTokens) return
    const [input, cached, output, shortLimit] = rate
    // Each model can span requests. Above this total we can't tell which requests used long rates.
    if (shortLimit !== undefined && part.inputTokens > shortLimit) return
    cost += (part.inputTokens - part.cachedInputTokens) * input + part.cachedInputTokens * cached + part.outputTokens * output
    inputTokens -= part.inputTokens
    cachedInputTokens -= part.cachedInputTokens
    outputTokens -= part.outputTokens
  }
  // Never price a partial or inconsistent breakdown as the entire attempt.
  if (inputTokens || cachedInputTokens || outputTokens) return
  return cost / 1_000_000
}
