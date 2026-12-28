type Params = Record<string, unknown>
type Action = { id: string; label: string; primary?: boolean }
type Option = { label: string; value: string; description?: string }
export type CodexField = {
  id: string
  label: string
  type: 'text' | 'password' | 'number' | 'select' | 'multiselect' | 'checkbox' | 'json'
  options?: Option[]
  required?: boolean
  value?: string
  allowOther?: boolean
  min?: number
  max?: number
  integer?: boolean
  minLength?: number
  maxLength?: number
  minItems?: number
  maxItems?: number
}
export type CodexPrompt = { title: string; detail?: string; fields?: CodexField[]; actions: Action[] }
export type CodexAnswer = { action: string; values: Record<string, string> }
export type CodexAttempt = { nodeId: string; attemptId: string }
export type CodexResponder = (method: string, params: Params, signal: AbortSignal, attempt?: CodexAttempt) => Promise<unknown>
type Ask = (prompt: CodexPrompt, signal: AbortSignal) => Promise<CodexAnswer | null>

const accept = { id: 'accept', label: 'Allow once', primary: true }
const session = { id: 'acceptForSession', label: 'Allow for session' }
const decline = { id: 'decline', label: 'Decline' }
const cancel = { id: 'cancel', label: 'Cancel' }

function detail(...items: unknown[]) {
  return items.filter(Boolean).map(item => typeof item === 'string' ? item : JSON.stringify(item, null, 2)).join('\n\n')
}

function decisionsFor(params: Params): unknown[] {
  if (Array.isArray(params.availableDecisions)) return params.availableDecisions
  const decisions: unknown[] = ['accept', 'acceptForSession']
  if (params.proposedExecpolicyAmendment) {
    decisions.push({ acceptWithExecpolicyAmendment: { execpolicy_amendment: params.proposedExecpolicyAmendment } })
  }
  if (Array.isArray(params.proposedNetworkPolicyAmendments)) {
    for (const rule of params.proposedNetworkPolicyAmendments) {
      decisions.push({ applyNetworkPolicyAmendment: { network_policy_amendment: rule } })
    }
  }
  return [...decisions, 'decline', 'cancel']
}

type Amendment = {
  acceptWithExecpolicyAmendment?: { execpolicy_amendment: string[] }
  applyNetworkPolicyAmendment?: { network_policy_amendment: { host: string; action: string } }
}

function approvalChoices(params: Params) {
  const choices = new Map<string, { action: Action; decision: unknown }>()
  for (const decision of decisionsFor(params)) {
    let action = [accept, session, decline, cancel].find(a => a.id === decision)
    if (params.kind === 'humanCommand' && (!action || action === session)) continue
    if (!action) {
      const prefix = (decision as Amendment)?.acceptWithExecpolicyAmendment?.execpolicy_amendment
      const rule = (decision as Amendment)?.applyNetworkPolicyAmendment?.network_policy_amendment
      const id = 'rule-' + choices.size
      if (Array.isArray(prefix)) {
        action = { id, label: 'Always allow commands starting with ' + JSON.stringify(prefix) }
      } else if (rule?.host && ['allow', 'deny'].includes(rule.action)) {
        action = { id, label: (rule.action === 'allow' ? 'Always allow ' : 'Always deny ') + rule.host }
      } else continue
    }
    choices.set(action.id, { action, decision })
  }
  return choices
}

async function approval(method: string, params: Params, ask: Ask, signal: AbortSignal) {
  const patch = method === 'applyPatchApproval' || method === 'item/fileChange/requestApproval'
  const choices = approvalChoices(params)
  const changes = Array.isArray(params.changes)
    ? params.changes.map(({ path, kind, diff }) => [
      kind?.type, path, kind?.move_path && '→ ' + kind.move_path,
    ].filter(Boolean).join(' ') + '\n' + diff).join('\n\n')
    : params.fileChanges
  const answer = await ask({
    title: patch ? 'Allow file changes?' : params.kind === 'writeStdin' ? 'Allow terminal input?' : 'Allow command?',
    detail: detail(params.reason, params.command, params.cwd, params.networkApprovalContext,
      params.additionalPermissions, params.grantRoot && 'Write access to ' + params.grantRoot, changes),
    actions: [...choices.values()].map(choice => choice.action),
  }, signal)
  // Use the server's original decision, never a rule or grant supplied by the renderer.
  const decision = choices.get(answer?.action ?? '')?.decision ?? (choices.has('cancel') ? 'cancel' : 'decline')
  if (method === 'applyPatchApproval' || method === 'execCommandApproval') {
    if (decision === 'accept') return { decision: 'approved' }
    if (decision === 'acceptForSession') return { decision: 'approved_for_session' }
    return { decision: decision === 'decline' ? { denied: { rejection: 'Declined by user' } } : 'abort' }
  }
  return { decision }
}

type Question = { id: string; question: string; isSecret?: boolean; isOther?: boolean; options?: Omit<Option, 'value'>[] }

// Async messages and Graphit's fallback have titles and optional string choices,
// unlike the app server's blocking request with IDs and labeled options.
export async function askQuestions(respond: CodexResponder, signal: AbortSignal,
  source: { threadId: string; turnId?: string; itemId: unknown }, input: unknown) {
  if (!Array.isArray(input) || !input.length) throw new Error('Expected questions.')
  const questions: Question[] = input.map((entry, index) => {
    const { title, options } = entry ?? {}
    if (typeof title !== 'string' || !title.trim() || (options != null && (!Array.isArray(options) ||
        options.some(option => typeof option !== 'string' || !option.trim())))) {
      throw new Error('Expected a question title and optional text choices.')
    }
    return { id: 'question_' + index, question: title, isOther: true,
      options: options?.map((label: string) => ({ label })) }
  })
  const { answers } = await respond('item/tool/requestUserInput', { ...source, questions }, signal) as {
    answers: Record<string, { answers: string[] }>
  }
  return { userAnswers: questions.map(({ id, question }) => ({ question, answer: answers[id]?.answers[0] ?? null })) }
}

function questionField(q: Question): CodexField {
  const options = q.options?.map(option => ({ ...option, value: option.label }))
  return {
    id: q.id, label: q.question, required: true,
    type: q.isSecret ? 'password' : options?.length ? 'select' : 'text',
    options, allowOther: q.isOther,
  }
}

type Schema = {
  title?: string; description?: string; type?: string; default?: unknown; format?: string
  minLength?: number; maxLength?: number; minimum?: number; maximum?: number
  enum?: string[]; enumNames?: string[]; oneOf?: { title: string; const: string }[]
  minItems?: number; maxItems?: number; items?: { enum?: string[]; anyOf?: Schema['oneOf'] }
  properties?: Record<string, Schema>; required?: string[]
}

function formField(id: string, schema: Schema, required: boolean): CodexField {
  const { type, title, description, minLength, maxLength, minimum, maximum, minItems, maxItems } = schema
  const field: CodexField = { id, label: [title || id, description].filter(Boolean).join(' — '), required, type: 'text' }
  if (schema.default != null) field.value = typeof schema.default === 'string' ? schema.default : JSON.stringify(schema.default)
  const options = (schema.oneOf ?? schema.items?.anyOf)?.map(choice => ({ label: choice.title, value: choice.const }))
    ?? (schema.enum ?? schema.items?.enum)?.map((value, index) => ({ label: schema.enumNames?.[index] ?? value, value }))
  if (options?.length && options.every(o => typeof o.value === 'string')) {
    return { ...field, type: type === 'array' ? 'multiselect' : 'select', options, minItems, maxItems }
  }
  if (type === 'boolean') return { ...field, type: 'checkbox' }
  if (type === 'integer' || type === 'number') return { ...field, type: 'number', integer: type === 'integer', min: minimum, max: maximum }
  if (type === 'string') return { ...field, type: schema.format === 'password' ? 'password' : 'text', minLength, maxLength }
  return { ...field, type: 'json', label: field.label + '\n' + JSON.stringify(schema) }
}

function formValue(field: CodexField, value: string) {
  switch (field.type) {
    case 'checkbox': return value === 'true'
    case 'number': return Number(value)
    case 'json':
    case 'multiselect': return JSON.parse(value)
    default: return value
  }
}

async function elicitation(params: Params, ask: Ask, signal: AbortSignal) {
  const url = params.mode === 'url'
  if (!url && !['form', 'openai/form', 'openaiForm'].includes(String(params.mode))) {
    throw new Error('Unsupported MCP request mode ' + params.mode)
  }
  const schema = params.requestedSchema as Schema
  const raw = !url && !schema?.properties && schema?.type !== 'object'
  const fields: CodexField[] = url ? [] : raw ? [{ id: 'content', label: 'Response', type: 'json', required: true }]
    : Object.entries(schema.properties ?? {}).map(([id, field]) => formField(id, field, !!schema.required?.includes(id)))
  const answer = await ask({
    title: 'Request from ' + params.serverName,
    detail: detail(params.message, params.url, raw && schema), fields,
    actions: [{ id: 'accept', label: url ? 'Done' : 'Accept', primary: true }, decline],
  }, signal)
  if (answer?.action !== 'accept') return { action: answer?.action === 'decline' ? 'decline' : 'cancel', content: null, _meta: null }
  const content = url ? null : raw ? JSON.parse(answer.values.content) : Object.fromEntries(fields
    .filter(field => Object.hasOwn(answer.values, field.id) && (field.required || answer.values[field.id] !== ''))
    .map(field => [field.id, formValue(field, answer.values[field.id])]))
  return { action: 'accept', content, _meta: null }
}

export function createResponder(ask: Ask): CodexResponder {
  return async (method, params, signal) => {
    signal.throwIfAborted()
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
      case 'execCommandApproval':
      case 'applyPatchApproval':
        return approval(method, params, ask, signal)
      case 'item/permissions/requestApproval': {
        const answer = await ask({
          title: 'Allow additional permissions?', detail: detail(params.reason, params.cwd, params.permissions),
          actions: [{ ...accept, label: 'Allow for turn' }, session, decline],
        }, signal)
        const scope = answer?.action === session.id ? 'session' : 'turn'
        const allowed = scope === 'session' || answer?.action === accept.id
        const permissions = allowed ? Object.fromEntries(Object.entries(params.permissions as Params)
          .filter(([, value]) => value != null)) : {}
        return { permissions, scope }
      }
      case 'item/tool/requestUserInput': {
        const fields = (params.questions as Question[]).map(questionField)
        const answer = await ask({
          title: 'Codex needs your input', fields, actions: [{ id: 'send', label: 'Send', primary: true }, cancel],
        }, signal)
        const answers = answer?.action === 'send' ? Object.fromEntries(fields
          .filter(({ id }) => Object.hasOwn(answer.values, id))
          .map(({ id }) => [id, { answers: [answer.values[id]] }])) : {}
        return { answers }
      }
      case 'mcpServer/elicitation/request':
        return elicitation(params, ask, signal)
      default:
        throw new Error('Unsupported Codex request ' + method)
    }
  }
}
