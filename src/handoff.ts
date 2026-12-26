import { redact } from './codex-activity'
import type { WorkHandoff } from './shared'

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' })

// The source must judge independence. Graphit can enforce where each focus
// came from and prevent assigning the same sentence via two different quotes.
function focusChoices(instruction: string) {
  const choices = new Map<string, string[]>()
  if (redact(instruction) !== instruction) return choices
  for (const line of instruction.split(/\r?\n/)) {
    const keys: string[] = []
    for (const { segment } of sentences.segment(line)) {
      const focus = segment.trim()
      const key = focus.replace(/^(?:[-*•]|\d+[.)])\s+/, '').replace(/[.!?。！？]+$/, '')
        .replace(/\s+/g, ' ').toLowerCase()
      if (!/\p{L}/u.test(key) || key.endsWith(':') ||
          /^(?:do not|don['’]t|never|no|avoid|skip|then|before|after|unless)\b/.test(key)) continue
      keys.push(key)
      choices.set(focus, [key])
    }
    if (keys.length) choices.set(line.trim(), keys)
  }
  return choices
}

export function canHandoff(instruction: string): boolean {
  return new Set([...focusChoices(instruction).values()].flat()).size > 1
}

export function parseHandoff(instruction: string, args: unknown): WorkHandoff {
  if (!args || typeof args !== 'object' || Object.getPrototypeOf(args) !== Object.prototype ||
      Object.keys(args).length !== 3 || !('independent' in args) || args.independent !== true ||
      !('summary' in args) || typeof args.summary !== 'string' || !args.summary.trim() ||
      !('steps' in args) || !Array.isArray(args.steps) || args.steps.length < 2) {
    throw new Error('Provide a concise summary, independent: true and distinct remaining steps.')
  }
  const summary = args.summary.trim()
  if (redact(summary) !== summary) throw new Error('Remove credentials from the handoff summary.')
  const choices = focusChoices(instruction)
  const assigned = new Set<string>()
  const steps: WorkHandoff['steps'] = []
  for (const value of args.steps) {
    const focus = typeof value === 'string' ? value.trim() : ''
    const keys = choices.get(focus)
    if (!keys || keys.some(key => assigned.has(key))) {
      throw new Error('Use distinct, non-overlapping whole sentences or lines verbatim from the assigned task.')
    }
    for (const key of keys) assigned.add(key)
    steps.push({ focus, status: 'pending' })
  }
  return { summary, steps }
}

function validResult({ output, additions }: Pick<WorkHandoff, 'output' | 'additions'>) {
  return (output === undefined || typeof output === 'string') &&
    (additions === undefined || (Array.isArray(additions) && additions.every(item =>
      typeof item?.title === 'string' && typeof item.description === 'string')))
}

// A saved handoff must still be a valid split of this exact task. Never treat
// a malformed result as completed work or let a checkpoint add instructions.
export function validateHandoff(instruction: string, handoff: WorkHandoff) {
  if (!handoff || !validResult(handoff) || !Array.isArray(handoff.steps) ||
      (handoff.developerSteering !== undefined && (!Array.isArray(handoff.developerSteering) ||
        !handoff.developerSteering.every(text => typeof text === 'string' && text.trim() && redact(text) === text))) ||
      !handoff.steps.every(step => step && validResult(step) &&
        ['pending', 'running', 'completed', 'failed', 'stopped'].includes(step.status) &&
        (step.attemptId === undefined || (typeof step.attemptId === 'string' && step.attemptId.trim())) &&
        (step.status !== 'completed' || step.output?.trim()))) {
    throw new Error('Invalid handoff checkpoint.')
  }
  const parsed = parseHandoff(instruction, {
    summary: handoff.summary, independent: true, steps: handoff.steps.map(step => step.focus),
  })
  if (parsed.summary !== handoff.summary || parsed.steps.some((step, i) => step.focus !== handoff.steps[i].focus)) {
    throw new Error('Invalid handoff checkpoint.')
  }
}
