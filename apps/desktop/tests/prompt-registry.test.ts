// Run from the project root: node_modules/.bin/esbuild tests/prompt-registry.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import { PromptRegistry } from '../src/prompt-registry'
import type { PromptRequest } from '../src/shared'

const signal = new AbortController().signal
const input = 'item/tool/requestUserInput'
const question = { questions: [{ id: 'choice', question: 'Which option?' }] }
const answer = (choice: string) => ({ action: 'send', values: { choice } })
const result = (choice: string) => ({ answers: { choice: { answers: [choice] } } })

function setup() {
  let pending: PromptRequest[] = []
  const prompts = new PromptRegistry(requests => { pending = requests })
  return { prompts, requests: () => pending }
}

test('parallel nodes and Quick Chat can answer identical questions independently in any order', async () => {
  const { prompts, requests } = setup()
  const run = prompts.responder({ canvasId: 'canvas' }, signal)
  const chat = prompts.responder({ chatId: 'chat' }, signal)
  const first = run(input, { ...question, nodeId: 'b', attemptId: 'other' }, signal, { nodeId: 'a', attemptId: 'first' })
  const second = run(input, question, signal, { nodeId: 'b', attemptId: 'second' })
  const third = chat(input, { questions: [{ ...question.questions[0], isSecret: true }] },
    signal, { nodeId: 'chat', attemptId: 'third' })
  const [a, b, c] = requests()
  assert.deepEqual(requests().map(({ canvasId, nodeId, chatId, attemptId }) => [canvasId, nodeId, chatId, attemptId]), [
    ['canvas', 'a', undefined, 'first'], ['canvas', 'b', undefined, 'second'], [undefined, undefined, 'chat', 'third'],
  ])
  assert.equal(c.prompt.fields?.[0].type, 'password')
  prompts.answer(c.id, c.attemptId, answer('private-value'))
  assert.deepEqual(await third, result('private-value'))
  assert.deepEqual(requests(), [a, b])
  assert.doesNotMatch(JSON.stringify(requests()), /private-value/)
  prompts.answer(b.id, b.attemptId, answer('B'))
  assert.deepEqual(await second, result('B'))
  assert.deepEqual(requests(), [a])
  prompts.answer(a.id, a.attemptId, answer('A'))
  assert.deepEqual(await first, result('A'))
  assert.deepEqual(requests(), [])
})

test('a fixed choice rejects unlisted values without closing the request or restricting custom fields', async () => {
  const { prompts, requests } = setup()
  const chat = prompts.responder({ chatId: 'chat' }, signal)
  const options = [{ label: 'Trail map' }, { label: 'Area map' }]
  const pending = chat(input, { questions: [
    { id: 'map', question: 'Which map?', options },
    { id: 'backup', question: 'Alternate map?', options, isOther: true },
  ] }, signal, { nodeId: 'chat', attemptId: 'current' })
  const [request] = requests()
  function submit(map: string) {
    prompts.answer(request.id, request.attemptId, { action: 'send', values: { map, backup: 'City map' } })
  }
  assert.throws(() => submit('City map'))
  assert.deepEqual(requests(), [request])
  submit('Trail map')
  assert.deepEqual(await pending, { answers: { map: { answers: ['Trail map'] }, backup: { answers: ['City map'] } } })
  assert.deepEqual(requests(), [])
})

test('a withdrawn request or old attempt cannot answer the next turn in the same chat', async () => {
  const { prompts, requests } = setup()
  const chat = prompts.responder({ chatId: 'chat' }, signal)
  const server = new AbortController()
  const old = chat(input, question, server.signal, { nodeId: 'chat', attemptId: 'old' })
  const [withdrawn] = requests()
  server.abort()
  assert.deepEqual(await old, { answers: {} })
  assert.deepEqual(requests(), [])
  const next = chat(input, question, signal, { nodeId: 'chat', attemptId: 'new' })
  const [current] = requests()
  prompts.answer(withdrawn.id, withdrawn.attemptId, answer('late'))
  prompts.answer(current.id, withdrawn.attemptId, answer('stale'))
  assert.deepEqual(requests(), [current])
  prompts.answer(current.id, current.attemptId, answer('current'))
  assert.deepEqual(await next, result('current'))
})

test('stopping a canvas cancels its prompts and leaves other permission decisions explicit', async () => {
  const { prompts, requests } = setup()
  const owner = new AbortController()
  const run = prompts.responder({ canvasId: 'one' }, owner.signal)
  const other = prompts.responder({ canvasId: 'two' }, signal)
  const scope = { nodeId: 'a', attemptId: 'one' }
  const command = run('item/commandExecution/requestApproval', { command: 'build' }, signal, scope)
  const choice = run(input, question, signal, scope)
  const permissions = { network: { enabled: true } }
  const grant = other('item/permissions/requestApproval', { permissions }, signal, { ...scope, attemptId: 'two' })
  assert.equal(requests().length, 3)
  owner.abort()
  assert.deepEqual(await command, { decision: 'cancel' })
  assert.deepEqual(await choice, { answers: {} })
  const [active] = requests()
  assert.equal(active.canvasId, 'two')
  assert.throws(() => prompts.answer(active.id, active.attemptId, answer('yes')), /Invalid Codex response/)
  assert.throws(() => prompts.answer(active.id, active.attemptId, { action: 'accept', values: { ok: true } }),
    /Invalid Codex response/)
  assert.deepEqual(requests(), [active])
  prompts.answer(active.id, active.attemptId, { action: 'accept', values: {} })
  assert.deepEqual(await grant, { permissions, scope: 'turn' })
})

test('missing or mismatched attempt ownership never opens a prompt', async () => {
  const { prompts, requests } = setup()
  const chat = prompts.responder({ chatId: 'chat' }, signal)
  await assert.rejects(chat(input, question, signal), /No matching attempt/)
  await assert.rejects(chat(input, question, signal, { nodeId: 'other', attemptId: 'other' }), /No matching attempt/)
  assert.deepEqual(requests(), [])
})
