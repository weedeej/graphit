import type { Activity } from './shared'
import { subagentActivity, type SubagentActivity } from './subagent-activity'
import type { Document } from './workspace'

type CardHistory = Pick<Document, 'activity' | 'activityScope' | 'progress' | 'run' | 'usageAttempts'>
type Scope = {
  attempts: Set<string>
  liveOnly: boolean
  dispatches: Set<string>
  skippedStepDispatch?: string
}

export function cardActivity(history: CardHistory) {
  return cardEntries(history, 'log')
}

export function cardSubagents(history: CardHistory) {
  const byNode = new Map<string, SubagentActivity[]>()
  for (const [nodeId, entries] of cardEntries(history, 'subagents')) {
    const agents = subagentActivity(entries)
    if (agents.size) byNode.set(nodeId, [...agents.values()])
  }
  return byNode
}

function cardEntries({ activity, activityScope, progress, run, usageAttempts }: CardHistory, view: 'log' | 'subagents') {
  const byNode = new Map<string, Activity[]>()
  if (!activity.length || !progress.length) return byNode

  const latest = new Map<string, string>()
  const sources = new Map<string, string>()
  const known = new Set<string>()
  for (const { nodeId, attemptIds } of run?.nodes ?? []) {
    for (const id of attemptIds) known.add(id)
    const last = attemptIds.at(-1)
    if (last) latest.set(nodeId, last)
  }
  // Live usage keeps advancing after the renderer receives its run snapshot.
  for (const { nodeId, attemptId, stepIndex } of usageAttempts ?? []) {
    known.add(attemptId)
    latest.set(nodeId, attemptId)
    if (stepIndex === undefined) sources.set(nodeId, attemptId)
  }

  const scopes = new Map<string, Scope>()
  for (const { nodeId, status, handoff } of progress) {
    if (view === 'log' && status !== 'running' && status !== 'completed') continue
    // A resumed handoff can span dispatches. Its checkpoint excludes steps
    // replaced by a retry, even before the replacement emits any activity.
    const attempts = new Set<string>()
    const source = (handoff ? sources : latest).get(nodeId)
    if (source) attempts.add(source)
    for (const step of handoff?.steps ?? []) {
      if (step.attemptId) attempts.add(step.attemptId)
    }
    scopes.set(nodeId, { attempts, liveOnly: status === 'running' && !handoff, dispatches: new Set() })
  }

  const dispatchId = activityScope?.dispatchId ?? run?.dispatchId
  const candidates: { item: Activity; dispatch: string }[] = []
  for (const [index, item] of activity.entries()) {
    if (view === 'subagents' && !item.subagent) continue
    const scope = scopes.get(item.nodeId)
    if (!scope) continue
    const [dispatch, attempt, entry] = item.id.split(':', 3)
    const current = index >= (activityScope?.start ?? 0) && (dispatchId ? dispatch === dispatchId : !!activityScope)
    // A fresh running checkpoint can arrive before its first usage snapshot.
    if (!current && (scope.liveOnly || !scope.attempts.size)) continue

    // Worker entries have dispatch:attempt:item IDs. Step markers omit the
    // item ID and older canvases can have attempt:item IDs without a dispatch.
    const workerAttempt = view === 'subagents' ? item.attemptId : undefined
    const matches = workerAttempt ? scope.attempts.has(workerAttempt)
      : scope.attempts.has(attempt) || scope.attempts.has(dispatch)
    // Older handoff summaries have only a dispatch ID. They follow their
    // step marker even when a later dispatch replaces that failed step.
    if (item.kind === 'tool' && entry === undefined && known.has(attempt)) {
      scope.skippedStepDispatch = matches ? undefined : dispatch
    }
    if (scope.skippedStepDispatch === dispatch && !matches) continue
    if (scope.attempts.size && !matches &&
      (workerAttempt || entry !== undefined || known.has(attempt) || known.has(dispatch))) continue
    if (current || matches) scope.dispatches.add(dispatch)
    candidates.push({ item, dispatch })
  }

  // Older replies and steering have only a dispatch ID. They can precede
  // the worker's first entry, so resolve their dispatch before emitting in order.
  for (const { item, dispatch } of candidates) {
    if (!scopes.get(item.nodeId)!.dispatches.has(dispatch)) continue
    const entries = byNode.get(item.nodeId)
    if (entries) entries.push(item)
    else byNode.set(item.nodeId, [item])
  }
  return byNode
}
