// node --test tests/external-mcp-git.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { isolatedHost } from './external-mcp-host.mjs'

const base = 'Home\nProducts\nHelp\nBlog\nNews\nTeam\nDocs\nPress\n' +
  'Jobs\nSales\nStore\nEvents\nFAQ\nSupport\nAbout\nContact\nLinks\n'

// Only Codex is simulated. The node edits two lines in one hunk, and the
// Quick Chat turn reports a completed edit in another project.
function appServer() {
  const { readFileSync, writeFileSync } = require('node:fs')
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid), turnId = 'edit'
  const event = (method, data) => send({ method, params: { threadId, turnId, ...data } })
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({
      id, result: { thread: { id: threadId }, modelProvider: params.modelProvider, cwd: process.cwd() },
    })
    if (method !== 'turn/start') return send({ id, result: {} })
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    const path = params.outputSchema ? 'links.md' : '../other/footer.md'
    const diff = params.outputSchema
      ? '@@ -1,4 +1,4 @@\n-Home\n+Overview\n Products\n-Help\n+Support center\n Blog\n'
      : '@@ -1 +1 @@\n-About us\n+Our story\n'
    const original = readFileSync(path, 'utf8')
    writeFileSync(path, original.replace('Home', 'Overview').replace('Help', 'Support center').replace('About us', 'Our story'))
    const changes = [{ path, kind: { type: 'update' }, diff }]
    event('item/completed', { item: { id: 'edit', type: 'fileChange', status: 'completed', changes } })
    const output = 'Updated links'
    const text = params.outputSchema ? JSON.stringify({ status: 'completed', output, additions: [] }) : output
    event('item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text } })
    event('turn/completed', { turn: { id: turnId, status: 'completed' } })
  })
}

function repository(folder) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const git = (...args) => execFileSync('git', args, {
    cwd: folder, windowsHide: true, encoding: 'utf8', stdio: 'pipe',
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(folder, '.git', 'empty-config') },
  })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Developer')
  git('config', 'user.email', 'dev@example.test')
  git('config', 'core.autocrlf', 'false')
  writeFileSync(join(folder, 'links.md'), base)
  writeFileSync(join(folder, 'footer.md'), 'About us\n')
  git('add', '.')
  git('commit', '-qm', 'Add website links')
  return git
}

async function fixture(t) {
  const host = isolatedHost()
  const { desktop } = host
  const { projects: [{ id: projectId, folder }] } = desktop.snapshot()
  const previous = process.env.GRAPHIT_CODEX
  const clients = []
  t.after(async () => {
    if (previous === undefined) delete process.env.GRAPHIT_CODEX
    else process.env.GRAPHIT_CODEX = previous
    for (const client of clients) await client.close()
    await host.close()
  })
  process.env.GRAPHIT_CODEX = process.execPath
  writeFileSync(join(folder, 'app-server'), '(' + appServer.toString() + ')()')
  const git = repository(folder)
  const { id: canvasId, graph } = await desktop.newCanvas(projectId)
  graph.nodes[0].instruction = 'Update links.'
  await desktop.save(graph, canvasId)
  const node = { canvasId, nodeId: graph.startId }
  const target = { projectId, ...node }, chat = { projectId, chatId: 'chat' }
  await desktop.openChat(chat.chatId, projectId)
  const status = await host.startHttp()
  const url = status.urls.find(value => new URL(value).hostname === '127.0.0.1')
  async function connect(projects) {
    const { key, token } = await desktop.createMcpKey(projects)
    const client = new Client({ name: 'git-client', version: 'test' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }))
    const invoke = (action, args) => client.callTool({ name: 'graphit_git_' + action, arguments: args })
    async function call(action, ids, args = {}) {
      const result = await invoke(action, { ...ids, ...args })
      assert.ok(!result.isError, action + ' ' + JSON.stringify(result.content))
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
      const { connectionId, ...view } = result.structuredContent
      assert.equal(connectionId, key.id)
      for (const [name, value] of Object.entries(ids)) assert.equal(view[name], value)
      return view
    }
    async function denied(action, ids, args = {}) {
      const result = await invoke(action, { ...ids, ...args })
      assert.equal(result.isError, true, action + ' ' + JSON.stringify(args))
      assert.equal(result.structuredContent, undefined)
    }
    return { client, call, denied }
  }
  return { host, desktop, folder, git, graph, node, target, chat, connect, ...await connect([projectId]) }
}

test('HTTP Git tools respect project and checkout grants, including edits from Quick Chat', async t => {
  const { host, desktop, client, target, chat, call, denied, connect } = await fixture(t)
  const other = join(host.root, 'other')
  mkdirSync(other)
  const git = repository(other)
  writeFileSync(join(other, 'links.md'), 'Private links\n')
  git('add', 'links.md')
  const index = git('ls-files', '--stage')
  await desktop.sendChat(chat.chatId, chat.projectId, 'Update the footer.')
  const repositories = await desktop.gitChanges(chat)
  const all = await connect('all')
  assert.deepEqual((await all.call('changes', chat)).repositories, repositories)
  assert.deepEqual((await call('changes', chat)).repositories, repositories.filter(repo => repo.root !== other))
  const { project } = await desktop.openProject(other)
  const canvas = await desktop.newCanvas(project.id)
  const foreign = { projectId: project.id, canvasId: canvas.id, nodeId: canvas.graph.startId }
  const both = await connect([chat.projectId, project.id])
  assert.deepEqual((await both.call('changes', chat)).repositories, repositories)
  assert.deepEqual((await call('changes', chat)).repositories, repositories.filter(repo => repo.root !== other))
  const { root, branch, head } = repositories.find(repo => repo.root === other)
  const file = { root, branch, head, path: 'footer.md', group: 'unstaged' }
  const { review } = await both.call('diff', chat, { file })
  assert.deepEqual(review, await desktop.gitReview(chat, file))
  const { revision, changes: [{ id }] } = review
  const selection = { file, revision, ids: [id] }
  const cached = { ...file, path: 'links.md', group: 'staged' }
  const undo = await desktop.gitReview(chat, cached)
  const available = await desktop.gitCommitPreview(chat, { root, branch, head, picks: [] })
  const [{ path, revision: staged }] = available.files
  const request = { root, branch, head, picks: [{ path, revision: staged }] }
  const preview = await desktop.gitCommitPreview(chat, request)
  const { tools } = await client.listTools()
  for (const [action, args, readOnly = false] of [
    ['changes', {}, true], ['diff', { file }, true], ['history', { file }, true],
    ['comment', { file, revision, line: review.diff.split('\n').indexOf('+Our story'), text: 'Good' }],
    ['accept', selection], ['reject', { ...selection, confirm: true }],
    ['stage', { file, revision }], ['unstage', { file: cached, revision: undo.revision }],
    ['commit_preview', { request }, true], ['commit', { request, revision: preview.revision, message: 'Update', confirm: true }],
  ]) {
    const tool = tools.find(tool => tool.name === 'graphit_git_' + action)
    assert.ok(tool, action)
    assert.equal(tool.annotations.readOnlyHint, readOnly, action)
    await denied(action, foreign, args)
    if (action !== 'changes') await denied(action, chat, args)
  }
  await denied('changes', { ...target, ...chat })
  await denied('changes', { ...foreign, projectId: target.projectId })
  await denied('changes', { ...chat, connectionId: 'spoofed' })
  await both.denied('diff', target, { file })
  assert.deepEqual(await desktop.gitReview(chat, file), review)
  assert.equal(git('ls-files', '--stage'), index)
  await both.call('unstage', chat, { file: cached, revision: undo.revision })
  assert.equal(git('diff', '--cached'), '')
  const working = { ...cached, group: 'unstaged' }
  const { review: redo } = await both.call('diff', chat, { file: working })
  await both.call('stage', chat, { file: working, revision: redo.revision })
  assert.equal(git('ls-files', '--stage'), index)
  assert.deepEqual(await desktop.gitReview(chat, file), review)
  writeFileSync(join(other, file.path), 'Company history\n')
  await both.denied('reject', chat, { ...selection, confirm: true })
  await both.denied('stage', chat, { file, revision })
  assert.equal(readFileSync(join(other, file.path), 'utf8'), 'Company history\n')
  assert.equal(git('ls-files', '--stage'), index)
  assert.equal(git('rev-parse', 'HEAD').trim(), head)
  await desktop.closeChat(chat.chatId)
  await both.denied('changes', chat)
  await both.denied('diff', chat, { file })
  assert.deepEqual(desktop.snapshot().live.chats, [])
})

test('node comments and decisions apply only to eligible edits, preserving nearby work and the index', async t => {
  const { desktop, folder, git, graph, node, target, chat, call, denied } = await fixture(t)
  const updates = []
  t.after(desktop.subscribe((type, update) => { if (type === 'git-changed') updates.push(update) }))
  const links = join(folder, 'links.md')
  const staged = base.replace('Jobs', 'Careers')
  writeFileSync(links, staged)
  git('add', 'links.md')
  const index = git('ls-files', '--stage')
  const local = staged.replace('News', 'Updates')
  writeFileSync(links, local)
  assert.equal((await desktop.run(graph, node.canvasId, 'run')).status, 'completed')
  const { repositories } = await call('changes', target)
  assert.deepEqual(repositories, await desktop.gitChanges(node))
  const [{ root, branch, head }] = repositories
  const file = { root, branch, head, path: 'links.md', group: 'unstaged' }
  const { history } = await call('history', target, { file })
  assert.match(history, /Add website links/)
  assert.equal(history, await desktop.gitFile(node, { ...file, view: 'history' }))
  const { review } = await call('diff', target, { file })
  assert.deepEqual(review, await desktop.gitReview(node, file))
  assert.match(review.diff, /\+Updates/)
  assert.equal(review.changes.length, 2)
  const [keep, remove] = review.changes
  const note = { line: review.diff.split('\n').indexOf('+Overview'), text: 'Keep this.' }
  const { review: commented } = await call('comment', target, { file, revision: review.revision, ...note })
  assert.deepEqual(commented.comments, [note])
  await denied('accept', target, { file, revision: review.revision, ids: [keep.id] })
  const { review: accepted } = await call('accept', target, { file, revision: commented.revision, ids: [keep.id] })
  assert.equal(accepted.changes[0].accepted, true)
  assert.deepEqual(updates.splice(0), [commented, accepted].map(review => ({ kind: 'review', target: node, file, review })))
  const { review: isolated } = await call('diff', chat, { file })
  assert.deepEqual(isolated.comments, [])
  assert.deepEqual(isolated.changes, [])
  await denied('reject', chat, { file, revision: isolated.revision, ids: [remove.id], confirm: true })
  const reject = { file, revision: accepted.revision, ids: [remove.id] }
  await denied('reject', target, reject)
  await denied('reject', target, { ...reject, confirm: false })
  await denied('reject', target, { ...reject, ids: [remove.id, keep.id], confirm: true })
  assert.equal(readFileSync(links, 'utf8'), local.replace('Home', 'Overview').replace('Help', 'Support center'))
  const { review: remaining } = await call('reject', target, { ...reject, confirm: true })
  assert.deepEqual(updates, [{ kind: 'checkout', root, path: file.path }])
  assert.deepEqual(remaining, await desktop.gitReview(node, file))
  assert.deepEqual((await call('diff', target, { file })).review, remaining)
  assert.deepEqual(remaining.comments, [note])
  assert.deepEqual(remaining.changes.map(change => change.accepted), [true])
  assert.equal(readFileSync(links, 'utf8'), local.replace('Home', 'Overview'))
  assert.equal(git('ls-files', '--stage'), index)
})

test('node and Quick Chat stage and undo a hunk, then commit exactly the confirmed fresh preview', async t => {
  const { desktop, folder, git, target, chat, call, denied } = await fixture(t)
  const updates = []
  t.after(desktop.subscribe((type, update) => { if (type === 'git-changed') updates.push(update) }))
  const links = join(folder, 'links.md')
  const staged = base.replace('Jobs', 'Careers')
  writeFileSync(links, staged)
  writeFileSync(join(folder, 'footer.md'), 'Staged footer\n')
  git('add', '.')
  const index = git('ls-files', '--stage')
  const local = staged.replace('Home', 'Overview').replace('Links', 'Resources')
  writeFileSync(links, local)
  const { repositories: [{ root, branch, head }] } = await call('changes', target)
  const checkout = { root, branch, head }
  const file = { ...checkout, path: 'links.md', group: 'unstaged' }
  const { review } = await call('diff', target, { file })
  assert.equal(review.staging.hunks.length, 2)
  const stage = { file, revision: review.revision, hunk: review.staging.hunks[0] }
  assert.equal((await call('stage', target, stage)).staged, true)
  assert.equal(git('show', ':links.md'), staged.replace('Home', 'Overview'))
  const cached = { ...file, group: 'staged' }
  const undo = await desktop.gitReview(chat, cached)
  assert.equal((await call('unstage', chat, {
    file: cached, revision: undo.revision, hunk: undo.staging.hunks[0],
  })).staged, false)
  assert.equal(git('ls-files', '--stage'), index)
  assert.equal(readFileSync(links, 'utf8'), local)
  const fresh = await desktop.gitReview(chat, file)
  await call('stage', chat, { ...stage, revision: fresh.revision })
  async function previewFirstHunk() {
    const { preview: { files } } = await call('commit_preview', chat, { request: { ...checkout, picks: [] } })
    const { path, revision, hunks } = files.find(entry => entry.path === file.path)
    assert.equal(hunks.length, 2)
    const request = { ...checkout, picks: [{ path, revision, hunks: [hunks[0].line] }] }
    const { preview } = await call('commit_preview', chat, { request })
    assert.deepEqual(preview, await desktop.gitCommitPreview(chat, request))
    return { args: { request, revision: preview.revision, message: 'Rename home' }, diff: preview.diff }
  }
  const { args: commit } = await previewFirstHunk()
  await denied('commit', chat, commit)
  await denied('commit', chat, { ...commit, confirm: false })
  assert.equal(git('rev-parse', 'HEAD').trim(), head)
  writeFileSync(links, staged.replace('Home', 'Welcome'))
  git('add', file.path)
  writeFileSync(links, local.replace('Overview', 'Welcome'))
  const changed = git('ls-files', '--stage')
  await denied('commit', chat, { ...commit, confirm: true })
  assert.equal(git('rev-parse', 'HEAD').trim(), head)
  const { args: next, diff } = await previewFirstHunk()
  const { commitId } = await call('commit', chat, { ...next, confirm: true })
  const checkoutUpdate = { kind: 'checkout', root, path: file.path }
  assert.deepEqual(updates, [checkoutUpdate, checkoutUpdate, checkoutUpdate, { kind: 'checkout', root }])
  assert.equal(git('rev-parse', 'HEAD').trim(), commitId)
  assert.equal(git('rev-parse', 'HEAD^').trim(), head)
  assert.equal(git('log', '-1', '--format=%s').trim(), next.message)
  assert.equal(git('show', '--format=', 'HEAD'), diff)
  assert.equal(git('show', 'HEAD:links.md'), base.replace('Home', 'Welcome'))
  assert.equal(git('show', 'HEAD:footer.md'), 'About us\n')
  assert.equal(git('ls-files', '--stage'), changed)
  assert.equal(readFileSync(links, 'utf8'), local.replace('Overview', 'Welcome'))
})
