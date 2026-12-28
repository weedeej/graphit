// Run from the project root: node_modules/.bin/esbuild tests/codex-request.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import { createResponder } from '../src/codex-request'

const signal = new AbortController().signal
const command = 'item/commandExecution/requestApproval'
const permissions = 'item/permissions/requestApproval'
const elicitation = 'mcpServer/elicitation/request'
const dismiss = createResponder(async () => null)

test('command choices show the exact rule to save and return only a decision offered by Codex', async () => {
  const amend = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['npm', 'run', 'lint'] } }
  const network = { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'example.org', action: 'deny' } } }
  const params = { command: 'npm run lint', cwd: '/app', availableDecisions: ['accept', amend, network, 'decline'] }
  const respond = createResponder(async prompt => {
    assert.match(prompt.detail!, /npm run lint/)
    assert.match(prompt.detail!, /\/app/)
    assert.equal(prompt.actions.length, params.availableDecisions.length)
    assert.match(prompt.actions[1].label, /npm.*run.*lint/)
    const rule = prompt.actions.find(choice => /deny example\.org/.test(choice.label))
    assert.ok(rule)
    return { action: rule.id, values: {} }
  })
  assert.deepEqual(await respond(command, params, signal), { decision: network })
  assert.deepEqual(await dismiss(command, params, signal), { decision: 'decline' })
})

test('human-only approvals can only approve the current command', async () => {
  const params = { command: 'npm test', kind: 'humanCommand', proposedExecpolicyAmendment: ['npm', 'test'] }
  const respond = createResponder(async prompt => {
    assert.deepEqual(prompt.actions.map(a => a.id), ['accept', 'decline', 'cancel'])
    return { action: 'accept', values: {} }
  })
  assert.deepEqual(await respond(command, params, signal), { decision: 'accept' })
  const stale = createResponder(async () => ({ action: 'acceptForSession', values: {} }))
  assert.deepEqual(await stale(command, params, signal), { decision: 'cancel' })
})

test('file approvals show the proposed patch and honor rejection', async () => {
  const changes = [{ path: 'report.txt', kind: { type: 'update' }, diff: '+Added' }]
  const respond = createResponder(async prompt => {
    assert.match(prompt.detail!, /report\.txt\n\+Added/)
    return { action: 'decline', values: {} }
  })
  assert.deepEqual(await respond('item/fileChange/requestApproval', { changes }, signal), { decision: 'decline' })
})

test('network and filesystem permissions require an explicit decision and keep the selected scope', async () => {
  const requested = { fileSystem: { write: ['/work'] }, network: { enabled: true } }
  const params = { permissions: requested }
  assert.deepEqual(await dismiss(permissions, params, signal), { permissions: {}, scope: 'turn' })
  for (const [action, scope] of [['accept', 'turn'], ['acceptForSession', 'session']]) {
    const respond = createResponder(async prompt => {
      assert.match(prompt.detail!, /\/work/)
      assert.match(prompt.detail!, /network/)
      return { action, values: { fileSystem: '/' } }
    })
    assert.deepEqual(await respond(permissions, params, signal), { permissions: requested, scope })
  }
})

test('Codex questions allow free text and mask secret answers without forwarding unrelated fields', async () => {
  const questions = [
    { id: 'color', question: 'Pick a color', options: [{ label: 'Red', description: 'Primary' }], isOther: true },
    { id: 'secret', question: 'Code', isSecret: true },
  ]
  const respond = createResponder(async prompt => {
    assert.equal(prompt.fields![0].allowOther, true)
    assert.equal(prompt.fields![1].type, 'password')
    return { action: 'send', values: { color: 'Green', secret: 'example', other: 'ignore' } }
  })
  assert.deepEqual(await respond('item/tool/requestUserInput', { questions }, signal), {
    answers: { color: { answers: ['Green'] }, secret: { answers: ['example'] } },
  })
  assert.deepEqual(await dismiss('item/tool/requestUserInput', { questions }, signal), { answers: {} })
})

test('MCP forms preserve field types, titles, supplied limits and optional blanks', async () => {
  const requestedSchema = {
    type: 'object',
    properties: {
      name: { type: 'string' },
      flag: { type: 'boolean' },
      total: { type: 'integer', minimum: 1 },
      region: { type: 'string', oneOf: [{ title: 'East', const: 'east' }] },
      tags: { type: 'array', items: { enum: ['new', 'old'] } },
    },
    required: ['flag', 'total'],
  }
  const params = { mode: 'form', serverName: 'reports', requestedSchema }
  const respond = createResponder(async prompt => {
    assert.equal(prompt.fields!.find(f => f.id === 'total')?.min, 1)
    assert.deepEqual(prompt.fields!.find(f => f.id === 'region')?.options, [{ label: 'East', value: 'east' }])
    return { action: 'accept', values: { name: '', flag: 'false', total: '8', region: 'east', tags: '["old"]' } }
  })
  assert.deepEqual(await respond(elicitation, params, signal), {
    action: 'accept', content: { flag: false, total: 8, region: 'east', tags: ['old'] }, _meta: null,
  })
  assert.deepEqual(await dismiss(elicitation, params, signal), { action: 'cancel', content: null, _meta: null })
})

test('MCP URL requests show the destination for manual completion and distinguish decline from cancellation', async () => {
  const params = { mode: 'url', serverName: 'reports', url: 'https://example.org' }
  const respond = createResponder(async prompt => {
    assert.match(prompt.detail!, /https:\/\/example\.org/)
    return { action: 'decline', values: {} }
  })
  assert.deepEqual(await respond(elicitation, params, signal), { action: 'decline', content: null, _meta: null })
})
