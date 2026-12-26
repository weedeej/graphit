// Run from the project root: node_modules/.bin/esbuild tests/pin-sources.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { LibraryStore } from '../src/library'
import { PinSources } from '../src/pin-sources'
import { PromptRegistry } from '../src/prompt-registry'
import type { PromptRequest } from '../src/shared'

function setup(t: TestContext) {
  const profile = mkdtempSync(join(tmpdir(), 'graphit-pins-'))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const store = new LibraryStore(profile, process.cwd())
  const { id: canvasId, projectId } = store.data.canvases[0]
  const other = store.openProject(profile).project.id
  const pins = () => store.project(projectId).pins ?? []
  const sources = new PinSources()
  let pending: PromptRequest[] = []
  const prompts = new PromptRegistry(requests => { pending = requests },
    (request, entries) => sources.pinChoices(store, request, entries))
  return { store, projectId, other, canvasId, sources, pins, prompts, current: () => pending[0] }
}

const draft = { kind: 'constraint', scope: 'project', text: 'Preserve local edits.' }
const signal = new AbortController().signal
const input = 'item/tool/requestUserInput'
const choice = { fieldIndex: 0, kind: 'decision', scope: 'project' }

test('only the matching settled result can be pinned, with safe selections allowed in mixed output', t => {
  const { store, projectId, other, canvasId, sources, pins } = setup(t)
  const nodeId = 'files'
  const source = { canvasId, nodeId, attemptId: 'latest' }
  const output = 'password=private-example\n' + draft.text
  const pin = (origin: unknown, text = draft.text) => sources.pinResult(store, projectId, origin, output, { ...draft, text })
  store.begin(canvasId, 'run')
  store.checkpoint(canvasId, { nodeId, status: 'running', output })
  store.usage(canvasId, { nodeId, attemptId: 'latest', status: 'running' })
  assert.throws(() => pin(source))
  store.checkpoint(canvasId, { nodeId, status: 'completed', output }, undefined,
    { nodeId, attemptId: 'latest', status: 'completed' })
  assert.throws(() => sources.pinResult(store, other, source, output, draft))
  assert.throws(() => sources.pinResult(store, projectId, source, draft.text, draft))
  assert.throws(() => pin({ ...source, requestId: 1, fieldIndex: 0 }))
  assert.throws(() => pin({ ...source, attemptId: 'earlier' }))
  assert.throws(() => pin({ canvasId, nodeId }))
  assert.throws(() => pin(source, 'private-example'))
  pin(source)
  assert.deepEqual(pins().map(({ source, text }) => ({ source, text })), [{ source, text: draft.text }])
  assert.doesNotMatch(JSON.stringify(pins()), /private-example/)
})

test('chat result and answer sources keep their turn across failures and expire when closed', async t => {
  const { store, projectId, other, sources, pins, prompts, current } = setup(t)
  const chatId = 'chat'
  const first = sources.beginTurn(chatId, projectId)
  first.usage({ nodeId: chatId, attemptId: 'first', status: 'completed' })
  first.complete(draft.text)
  sources.beginTurn(chatId, projectId)
  const third = sources.beginTurn(chatId, projectId)
  const attempt = { nodeId: chatId, attemptId: 'third' }
  third.usage({ ...attempt, status: 'running' })
  const source = { chatId, turn: 1, attemptId: 'first' }
  const pin = (turn: number, attemptId?: string) => sources.pinResult(store, projectId, { chatId, turn, attemptId }, draft.text, draft)
  assert.throws(() => sources.pinResult(store, other, source, draft.text, draft))
  assert.throws(() => sources.pinResult(store, projectId, source, 'A different reply', draft))
  assert.throws(() => pin(1, 'third'))
  assert.throws(() => pin(2))
  assert.throws(() => pin(3, 'third'))
  pin(1, 'first')
  const request = prompts.responder({ chatId }, signal)(input,
    { questions: [{ id: 'format', question: 'Which format?' }] }, signal, attempt)
  const { id } = current()
  prompts.answer(id, 'third', { action: 'send', values: { format: 'CSV' } }, [choice])
  await request
  assert.deepEqual(pins().map(p => p.source), [source, { chatId, turn: 3, attemptId: 'third', requestId: id, fieldIndex: 0 }])
  sources.closeChat(chatId)
  assert.throws(() => pin(1, 'first'))
})

test('only opted-in submitted answers are saved together, and invalid pins leave the form answerable', async t => {
  const { store, canvasId, pins, prompts, current } = setup(t)
  const attempt = { nodeId: 'files', attemptId: 'active' }
  store.begin(canvasId, 'run')
  store.checkpoint(canvasId, { nodeId: 'files', status: 'running' })
  store.usage(canvasId, { ...attempt, status: 'running' })
  const ask = prompts.responder({ canvasId }, signal)
  const pending = ask(input, { questions: [
    { id: 'format', question: 'Which format?', options: [{ label: 'CSV', description: 'Other proposal' }, { label: 'XML' }] },
    { id: 'detail', question: 'Any constraints?' },
    { id: 'code', question: 'Enter code', isSecret: true },
    { id: 'notes', question: 'Anything else?' },
  ] }, signal, attempt)
  const { id, attemptId } = current()
  const answer = { action: 'send', values: { format: 'CSV', detail: draft.text, code: 'private-example', notes: 'Ignore this' } }
  const constraint = { fieldIndex: 1, kind: 'constraint', scope: 'node' }
  const selected = [choice, constraint]
  assert.throws(() => prompts.answer(id, 'old', answer, selected))
  assert.throws(() => prompts.answer(id, attemptId, null, selected))
  assert.throws(() => prompts.answer(id, attemptId, { action: 'cancel', values: {} }, selected))
  for (const invalid of [choice, { ...constraint, fieldIndex: 2 }, { ...constraint, scope: 'invalid' },
    { ...constraint, text: 'Hidden value' }, { ...constraint, fieldIndex: -1 }]) {
    assert.throws(() => prompts.answer(id, attemptId, answer, [choice, invalid]))
  }
  for (const invalid of [{ format: 'Unlisted' }, { detail: 'private-example' }, { detail: 'token=hidden' },
    { notes: 'token=hidden', detail: 'hidden' }]) {
    assert.throws(() => prompts.answer(id, attemptId, { ...answer, values: { ...answer.values, ...invalid } }, selected))
  }
  assert.deepEqual(pins(), [])
  assert.equal(current().id, id)
  prompts.answer(id, attemptId, answer, selected)
  assert.deepEqual(await pending, { answers: Object.fromEntries(Object.entries(answer.values)
    .map(([key, value]) => [key, { answers: [value] }])) })
  assert.deepEqual(pins().map(({ text, source, kind, scope }) => ({ text, source, kind, scope })), [
    { text: 'Which format?\nCSV', source: { canvasId, ...attempt, requestId: id, fieldIndex: 0 }, kind: 'decision', scope: 'project' },
    { text: 'Any constraints?\n' + draft.text, source: { canvasId, ...attempt, requestId: id, fieldIndex: 1 }, kind: 'constraint', scope: 'node' },
  ])
  assert.throws(() => prompts.answer(id, attemptId, answer, selected))
  const permission = ask('item/permissions/requestApproval', { permissions: {} }, signal, attempt)
  const approval = current()
  assert.throws(() => prompts.answer(approval.id, attemptId, { action: 'accept', values: {} }, [choice]))
  prompts.answer(approval.id, attemptId, null)
  await permission
  const ordinary = ask(input, { questions: [{ id: 'format', question: 'Format?' }] }, signal, attempt)
  prompts.answer(current().id, attemptId, { action: 'send', values: { format: 'HTML' } })
  assert.deepEqual(await ordinary, { answers: { format: { answers: ['HTML'] } } })
  assert.equal(pins().length, selected.length)
})
