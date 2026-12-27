import { appRestartIntent } from './app-restart'
import type { RunState } from './run-state'
import type { ChatRestartState, Graph, Progress } from './shared'

export const appRestartLabel = {
  requested: 'Graphit restart requested',
  pending: 'Graphit restart pending',
  consumed: 'Graphit restart already used for this run',
  failed: 'Graphit restart failed',
}

// Quick Chat drafts have no graph node ID.
export type RestartDraft = Parameters<typeof appRestartIntent>[0] & { id?: string; instruction?: string }

export function appRestartView(step: RestartDraft, run?: RunState, chat?: ChatRestartState) {
  const intent = appRestartIntent(step)
  if (intent.state === 'none') return
  if (step.id === undefined) return chat?.pending ? 'pending' : intent.state
  // The canvas can have changed since these run inputs were approved.
  const record = run?.appRestarts?.find(r => r.nodeId === step.id && r.source === intent.source)
  if (!record) return intent.state
  const approved = run?.graph.nodes.find(node => node.id === step.id)
  return approved?.restartApp === true && approved.instruction === step.instruction ? record.state : intent.state
}

// Mirror recoverInputs locally. An upstream edit keeps a used restart.
export function restartRunAfterEdit(run: RunState | undefined, graph: Graph, progress: Progress[]) {
  if (!run) return
  if (run.appRestarts?.length) {
    const appRestarts = run.appRestarts.filter(({ nodeId }) => {
      const step = graph.nodes.find(node => node.id === nodeId)
      const status = step && appRestartView(step, run)
      return status === 'consumed' || (status === 'failed' &&
        progress.some(event => event.nodeId === nodeId && event.status === 'completed'))
    })
    if (appRestarts.length !== run.appRestarts.length) run = { ...run, appRestarts }
  }
  return run
}
