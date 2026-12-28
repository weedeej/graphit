import type { BuildDecision } from './build-needs'

export type AgentBuildDecision = Pick<BuildDecision, 'childId' | 'need' | 'state' | 'reason'>

export function agentBuildDecisions(decisions: readonly BuildDecision[], nodeId?: string): AgentBuildDecision[] {
  return decisions
    .filter(d => nodeId === undefined || d.childId === nodeId || d.need.producerIds.includes(nodeId))
    .map(({ childId, need, state, reason }) => ({ childId, need: structuredClone(need), state, reason }))
}
