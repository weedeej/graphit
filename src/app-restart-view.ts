import { appRestartIntent } from './app-restart'
import { sameRef } from './node-context'
import type { RunState } from './run-state'
import type { Graph } from './shared'

export const appRestartLabel = {
  possible: 'Graphit restart possible',
  requested: 'Graphit restart requested',
  pending: 'Graphit restart pending',
  consumed: 'Graphit restart already used for this run',
}

// Quick Chat drafts have no graph node ID.
export type RestartDraft = Parameters<typeof appRestartIntent>[0] & { id?: string }

// Read only the confirmed state, never the text of a steering message.
type RestartNode = RunState['nodes'][number] & { restartSteering?: { state: string } }

function sameRequest(before?: RestartDraft, after?: RestartDraft) {
  if (!before || !after || after.additionOf !== undefined || after.pending || after.rejected ||
    before.instruction !== after.instruction || before.restartApp !== after.restartApp ||
    before.peerRestart !== after.peerRestart) return false
  const prior = before.mentions?.instruction, next = after.mentions?.instruction
  return prior === next || (!!prior && !!next && prior.length === next.length &&
    prior.every((ref, i) => sameRef(ref, next[i]) && ref.start === next[i].start && ref.end === next[i].end))
}

function steeringIntent(node?: RestartNode) {
  switch (node?.restartSteering?.state) {
    case 'requested': return { state: 'requested', source: 'steering' } as const
    case 'conditional': return { state: 'possible', source: 'steering' } as const
    case 'cancelled': return { state: 'none' } as const
  }
}

export function appRestartView(step: RestartDraft, run?: RunState) {
  const draft = appRestartIntent(step)
  const override = steeringIntent(run?.nodes?.find(node => node.nodeId === step.id))
  const intent = override ?? draft
  const record = intent.state !== 'none' && step.id !== undefined
    ? run?.appRestarts?.find(r => r.nodeId === step.id && r.source === intent.source)
    : undefined
  // The canvas can have changed since these run inputs were approved.
  const status = record && run?.graph.nodes.find(node => node.id === step.id)?.instruction === step.instruction
    ? record.state : undefined
  return { draft, intent, status }
}

// Mirror recoverInputs locally. An upstream edit keeps a used restart, but
// changing the request itself must also clear any previous steering override.
export function restartRunAfterEdit(run: RunState | undefined, graph: Graph) {
  if (!run) return
  if (run.nodes?.some((node: RestartNode) => node.restartSteering)) {
    const approved = run.graph.nodes
    const nodes = run.nodes.map((node: RestartNode) => {
      if (!node.restartSteering || sameRequest(approved.find(n => n.id === node.nodeId),
        graph.nodes.find(n => n.id === node.nodeId))) return node
      const { restartSteering, ...rest } = node
      return rest
    })
    run = { ...run, nodes }
  }
  if (run.appRestarts?.length) {
    const appRestarts = run.appRestarts.filter(({ nodeId }) => {
      const step = graph.nodes.find(node => node.id === nodeId)
      return step && appRestartView(step, run).status === 'consumed'
    })
    if (appRestarts.length !== run.appRestarts.length) run = { ...run, appRestarts }
  }
  return run
}
