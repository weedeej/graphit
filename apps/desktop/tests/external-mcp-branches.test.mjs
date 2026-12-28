// node --test tests/external-mcp-branches.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { isolatedHost } from './external-mcp-host.mjs'

const bases = 'graphit_branch_bases', create = 'graphit_branch_result'
const groups = 'graphit_experiment_groups', compare = 'graphit_compare_experiments'
const review = 'graphit_review_adoption', apply = 'graphit_apply_adoption'
const page = 'Title\nMenu\nContent\nFooter\nLinks\n'
const read = (folder, path) => readFileSync(join(folder, path), 'utf8')
const write = (folder, path, text) => writeFileSync(join(folder, path), text)
const ref = ({ canvas: { projectId, canvasId } }) => ({ projectId, canvasId })

// Only Codex is simulated. Identical replies make attempts and turn numbers
// significant. One Quick Chat turn also edits a separate checkout.
function appServer() {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = String(process.pid)
  let turn = 0
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({
      id, result: { thread: { id: threadId }, cwd: process.cwd(), modelProvider: params.modelProvider },
    })
    if (method !== 'turn/start') return send({ id, result: {} })
    const turnId = String(++turn)
    const event = (method, data) => send({ method, params: { threadId, turnId, ...data } })
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    if (params.input[0].text === 'Edit linked page.') {
      const path = '../linked/draft.txt'
      require('node:fs').writeFileSync(path, 'Draft\n')
      const changes = [{ path, kind: { type: 'add' }, diff: '+Draft\n' }]
      event('item/completed', { item: { id: 'edit', type: 'fileChange', status: 'completed', changes } })
    }
    const output = 'Try a new layout.'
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
  }).trimEnd()
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Developer')
  git('config', 'user.email', 'dev@example.test')
  git('config', 'core.autocrlf', 'false')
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
  const git = repository(folder)
  write(folder, 'app-server', '(' + appServer.toString() + ')()')
  write(folder, 'page.txt', page)
  write(folder, 'notes.txt', 'Original\n')
  git('add', '.')
  git('commit', '-qm', 'Initial layout')
  const head = git('rev-parse', 'HEAD')
  async function connect(scope = 'all') {
    const status = await host.startHttp()
    const url = status.urls.find(value => new URL(value).hostname === '127.0.0.1')
    const { key, token } = await host.desktop.createMcpKey(scope)
    const client = new Client({ name: 'branch-client', version: 'test' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token, Connection: 'close' } },
    }))
    const invoke = (name, args) => client.callTool({ name, arguments: args })
    async function call(name, args) {
      const result = await invoke(name, args)
      assert.ok(!result.isError, name + ' ' + JSON.stringify(result.content))
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
      const { connectionId, ...view } = result.structuredContent
      assert.equal(connectionId, key.id)
      if (args.anchorId) assert.equal(view.anchorId, args.anchorId)
      return view
    }
    async function denied(name, args) {
      const result = await invoke(name, args)
      assert.equal(result.isError, true, name + ' ' + JSON.stringify(args))
      assert.equal(result.structuredContent, undefined)
    }
    return { client, invoke, call, denied }
  }
  const all = await connect()
  async function exact(target) {
    const { output, attemptId } = await all.call('graphit_get_result', target)
    assert.ok(attemptId)
    return { ...target, attemptId, output }
  }
  async function runNode() {
    const { id: canvasId, graph } = await desktop.newCanvas(projectId)
    graph.nodes[0].instruction = 'Review layout.'
    await desktop.save(graph, canvasId)
    assert.equal((await desktop.run(graph, canvasId, 'run')).status, 'completed')
    return exact({ projectId, canvasId, nodeId: graph.startId })
  }
  return { host, desktop, folder, projectId, git, head, runNode, exact, connect, ...all }
}

test('HTTP branch creation binds a pending canvas to the exact result commit and persists review decisions', async t => {
  const { host, desktop, git, folder, head, projectId, connect, client, call, denied, exact, runNode } = await fixture(t)
  const { tools } = await client.listTools()
  for (const [name, readOnly] of [
    [bases, true], [create, false], [groups, true], [compare, true], [review, true], [apply, false],
  ]) {
    const tool = tools.find(tool => tool.name === name)
    assert.ok(tool, name)
    assert.equal(tool.annotations.readOnlyHint, readOnly, name)
  }
  const limited = await connect([projectId])
  assert.ok(!(await limited.client.listTools()).tools.some(tool => tool.name === create))
  const first = await runNode()
  const { canvasId, nodeId } = first
  const graph = desktop.snapshot().canvases.find(doc => doc.id === canvasId).graph
  const { bases: [old] } = await call(bases, first)
  const branch = 'trial/wide', instruction = 'Widen the page.'
  const request = { ...first, base: old, branch, instruction }
  await assert.rejects(limited.invoke(create, request), /Tool unavailable/)
  await desktop.run(graph, canvasId, { retry: nodeId })
  const node = await exact({ projectId, canvasId, nodeId })
  assert.equal(node.output, first.output)
  assert.notEqual(node.attemptId, first.attemptId)
  await denied(bases, first)
  await denied(create, request)
  await denied(bases, { projectId, canvasId, nodeId, output: node.output })
  await denied(bases, { ...node, chatId: 'chat', turn: 1 })
  write(folder, 'page.txt', 'Newer\n')
  git('commit', '-qam', 'Newer layout')
  const latest = git('rev-parse', 'HEAD')
  await denied(create, { ...request, ...node })
  const { bases: [clean] } = await call(bases, node)
  write(folder, 'page.txt', 'Staged\n')
  git('add', 'page.txt')
  write(folder, 'page.txt', 'Unfinished\n')
  write(folder, 'private.txt', 'Private\n')
  const status = git('status', '--porcelain'), index = git('ls-files', '--stage')
  await denied(create, { ...request, ...node, base: clean })
  const { bases: choices } = await limited.call(bases, node)
  const origin = { canvasId, nodeId, attemptId: node.attemptId }
  assert.deepEqual(choices, await desktop.branchBases(origin, node.output))
  const [base] = choices
  assert.equal(base.recorded, true)
  assert.equal(base.revision, head)
  assert.equal(base.repo.head, latest)
  assert.deepEqual(base.repo.changes.map(change => change.group), ['staged', 'unstaged', 'untracked'])
  const args = { ...node, base, branch, instruction }
  for (const invalid of [
    { output: 'Other' }, { branch: 'main' }, { instruction: ' ' }, { base: { ...base, revision: latest } },
    { base: { ...base, repo: { ...base.repo, root: host.root } } },
  ]) await denied(create, { ...args, ...invalid })
  assert.equal(git('branch', '--list', branch), '')
  const opened = await call(create, args)
  const { project, canvas } = opened
  const target = ref(opened)
  assert.notEqual(project.projectId, projectId)
  assert.equal(project.branch, branch)
  assert.equal(target.projectId, project.projectId)
  assert.equal(canvas.pending, true)
  const [task] = canvas.graph.nodes
  assert.equal(task.instruction, instruction)
  assert.equal(task.pending, true)
  assert.deepEqual(task.resultEvidence, {
    source: (await call('graphit_get_result', { projectId, canvasId, nodeId })).source, quote: node.output,
  })
  const saved = desktop.snapshot()
  assert.deepEqual(saved.projects.find(item => item.id === target.projectId).experiment.origin, origin)
  const document = saved.canvases.find(doc => doc.id === target.canvasId)
  assert.deepEqual(document.graph, canvas.graph)
  assert.equal(document.run, undefined)
  assert.notEqual(project.folder, folder)
  assert.equal(git('-C', project.folder, 'branch', '--show-current'), branch)
  assert.equal(git('-C', project.folder, 'rev-parse', 'HEAD'), head)
  assert.equal(git('-C', project.folder, 'status', '--porcelain'), '')
  assert.equal(read(project.folder, 'page.txt'), page)
  await denied('graphit_start_run', { ...target, requestId: 'unreviewed' })
  await limited.denied('graphit_get_canvas', target)
  const { canvas: rejected } = await call('graphit_review_canvas', { ...target, decision: 'reject' })
  assert.equal(rejected.graph.nodes[0].rejected, true)
  await client.close()
  await limited.client.close()
  host.restart()
  const reader = await connect([target.projectId])
  assert.deepEqual((await reader.call('graphit_get_project', { projectId: target.projectId })).project, project)
  assert.deepEqual((await reader.call('graphit_get_canvas', target)).canvas.graph, rejected.graph)
  const { canvas: restored } = await reader.call('graphit_review_canvas', { ...target, nodeId: task.id, decision: 'accept' })
  assert.equal(restored.pending, false)
  assert.equal(restored.graph.nodes[0].rejected, undefined)
  assert.deepEqual(restored.graph.nodes[0].resultEvidence, task.resultEvidence)
  assert.deepEqual(host.desktop.snapshot().canvases.find(doc => doc.id === target.canvasId).graph, restored.graph)
  assert.equal(git('branch', '--show-current'), 'main')
  assert.equal(git('rev-parse', 'HEAD'), latest)
  assert.equal(git('status', '--porcelain'), status)
  assert.equal(git('ls-files', '--stage'), index)
  assert.equal(read(folder, 'page.txt'), 'Unfinished\n')
  assert.equal(read(folder, 'private.txt'), 'Private\n')
})

test('Quick Chat bases use the selected turn, allow fallback HEAD and enforce separate checkout grants', async t => {
  const { host, desktop, projectId, folder, head, connect, exact, call, denied } = await fixture(t)
  const linked = join(host.root, 'linked')
  mkdirSync(linked)
  const git = repository(linked)
  const chat = { projectId, chatId: 'layout' }
  await desktop.openChat(chat.chatId, projectId)
  await desktop.sendChat(chat.chatId, projectId, 'Edit linked page.')
  await desktop.sendChat(chat.chatId, projectId, 'Other advice?')
  const selected = await exact({ ...chat, turn: 1 })
  const second = await exact({ ...chat, turn: 2 })
  assert.equal(second.output, selected.output)
  await denied(bases, { ...selected, turn: 2 })
  const { bases: [source, unborn] } = await call(bases, selected)
  assert.equal(source.repo.root, folder)
  assert.equal(source.revision, head)
  assert.equal(unborn.repo.root, linked)
  assert.equal(unborn.revision, null)
  assert.deepEqual((await call(bases, second)).bases, [source])
  const args = { ...selected, branch: 'try-menu', instruction: 'Try a compact menu.' }
  await denied(create, { ...args, base: unborn })
  write(linked, 'menu.txt', 'Original menu\n')
  git('add', 'menu.txt')
  git('commit', '-qm', 'Create menu')
  const origin = { ...chat, turn: 1, attemptId: selected.attemptId }
  const choices = await desktop.branchBases(origin, selected.output)
  const base = choices.find(item => item.repo.root === linked)
  assert.equal(base.recorded, false)
  assert.equal(base.revision, git('rev-parse', 'HEAD'))
  const { project } = await desktop.openProject(linked)
  const limited = await connect([projectId])
  assert.deepEqual((await limited.call(bases, selected)).bases, [source])
  const both = await connect([projectId, project.id])
  assert.deepEqual((await both.call(bases, selected)).bases, choices)
  await denied(create, { ...args, base, turn: 2 })
  await denied(create, { ...args, base, ...second })
  const opened = await call(create, { ...args, base })
  const { projectId: anchorId, folder: worktree } = opened.project
  assert.equal(git('-C', worktree, 'rev-parse', 'HEAD'), base.revision)
  assert.equal(git('-C', worktree, 'status', '--porcelain'), '')
  assert.equal(read(linked, 'draft.txt'), 'Draft\n')
  assert.deepEqual(opened.canvas.graph.nodes[0].resultEvidence, { source: 'Quick Chat · Turn 1', quote: selected.output })
  assert.deepEqual(desktop.snapshot().projects.find(item => item.id === anchorId).experiment.origin, origin)
  await desktop.closeChat(chat.chatId)
  await denied(bases, selected)
  await denied(create, { ...args, branch: 'closed-chat', base })
  for (const scope of [[projectId, anchorId], [project.id, anchorId], [projectId, project.id]]) {
    const restricted = await connect(scope)
    await restricted.denied(compare, { anchorId })
    if (scope.includes(projectId)) assert.deepEqual((await restricted.call(groups, { projectId })).groups, [])
  }
  const granted = await connect([projectId, project.id, anchorId])
  const group = { anchorId, projectId, root: linked }
  assert.deepEqual((await granted.call(groups, { projectId })).groups, [group])
  assert.deepEqual((await granted.call(groups, { projectId: anchorId })).groups, [group])
  write(worktree, 'menu.txt', 'Compact menu\n')
  const { comparison } = await granted.call(compare, { anchorId })
  assert.deepEqual(comparison, await desktop.compareExperiments(anchorId))
  const ids = comparison.alternatives[0].files[0].changes.map(change => change.id)
  const selection = { anchorId, revision: comparison.revision, ids }
  const { review: { token } } = await granted.call(review, selection)
  assert.ok(token)
  git('-C', worktree, 'switch', '-q', '-c', 'different-menu')
  await granted.denied(apply, { ...selection, token })
  assert.equal(read(linked, 'menu.txt'), 'Original menu\n')
  const { comparison: switched } = await granted.call(compare, { anchorId })
  const [alternative] = switched.alternatives
  assert.deepEqual(alternative.files, [])
  assert.match(alternative.conflict, /worktree|branch|checkout/i)
  assert.ok(!alternative.conflict.includes(worktree))
})

test('comparison and reviewed adoption combine only authorized, current and compatible selections', async t => {
  const { desktop, projectId, folder, git, head, connect, runNode, call, denied } = await fixture(t)
  const node = await runNode()
  const { canvasId, nodeId, attemptId, output } = node
  const { bases: [base] } = await call(bases, node)
  await desktop.branchResult({ canvasId, nodeId, attemptId }, output, base, 'layout', 'Change the title.')
  const left = desktop.snapshot().projects.find(item => item.experiment?.checkout.branch === 'layout')
  const right = await call(create, { ...node, base, branch: 'navigation', instruction: 'Update links.' })
  const { projectId: anchorId } = right.project
  const { canvas } = await call('graphit_review_canvas', { ...ref(right), decision: 'accept' })
  assert.equal((await desktop.run(canvas.graph, canvas.canvasId, 'run')).status, 'completed')
  await desktop.openChat('trial', left.id)
  await desktop.sendChat('trial', left.id, 'What else?')
  const layout = page.replace('Title', 'Large title')
  const navigation = page.replace('Title', 'Short title').replace('Links', 'Resources')
  write(left.folder, 'page.txt', layout)
  write(right.project.folder, 'page.txt', navigation)

  const { groups: all } = await call(groups, { projectId })
  assert.equal(all.length, 1)
  assert.deepEqual(all[0], { anchorId: left.id, projectId, root: folder })
  const { comparison } = await call(compare, { anchorId })
  assert.deepEqual(comparison, await desktop.compareExperiments(left.id))
  const { revision, alternatives, evidence } = comparison
  assert.deepEqual(alternatives.map(item => item.id), [left.id, anchorId])
  assert.deepEqual(evidence.map(item => item.results[0].output), [output, output])
  assert.equal(evidence[0].results[0].source, 'Quick Chat · Turn 1')
  const [{ id: title }] = alternatives[0].files[0].changes
  const [{ id: other }, { id: links }] = alternatives[1].files[0].changes
  const limited = await connect([projectId, anchorId])
  assert.deepEqual((await limited.call(groups, { projectId })).groups, [{ anchorId, projectId, root: folder }])
  await limited.denied(compare, { anchorId: left.id })
  const { comparison: visible } = await limited.call(compare, { anchorId })
  assert.deepEqual(visible.alternatives, [alternatives[1]])
  assert.deepEqual(visible.evidence, [evidence[1]])
  await limited.denied(review, { anchorId, revision: visible.revision, ids: [title] })
  const selection = { revision, ids: [title, links] }
  const args = { anchorId, ...selection }
  await denied(review, { ...args, ids: [title, title] })
  await denied(review, { ...args, root: left.folder })
  const { review: conflict } = await call(review, { ...args, ids: [title, other] })
  assert.ok(conflict.conflicts.length)
  assert.equal(conflict.token, undefined)

  write(folder, 'notes.txt', 'Staged notes\n')
  git('add', 'notes.txt')
  write(folder, 'notes.txt', 'Private notes\n')
  const index = git('ls-files', '--stage')
  const target = { canvasId, nodeId }
  const file = { root: folder, branch: 'main', head, path: 'notes.txt', group: 'unstaged' }
  const before = await desktop.gitReview(target, file)
  const comment = await desktop.gitReview(target, file, {
    kind: 'comment', revision: before.revision, line: before.diff.split('\n').indexOf('+Private notes'), text: 'Keep.',
  })
  const updates = []
  t.after(desktop.subscribe((type, update) => { if (type === 'git-changed') updates.push(update) }))
  const { review: preview } = await call(review, args)
  assert.deepEqual(preview, await desktop.adoptExperiments(anchorId, selection))
  assert.ok(preview.token)
  assert.match(preview.diff, /\+Large title/)
  assert.match(preview.diff, /\+Resources/)
  assert.doesNotMatch(preview.diff, /Short title/)
  const confirmed = { ...args, token: preview.token }
  await denied(apply, args)
  await denied(apply, { ...confirmed, ids: [links] })
  await limited.denied(apply, confirmed)
  assert.equal(read(folder, 'page.txt'), page)
  const local = page.replace('Content', 'Unfinished content')
  write(folder, 'page.txt', local)
  await denied(apply, confirmed)
  assert.equal(read(folder, 'page.txt'), local)
  const fresh = await desktop.adoptExperiments(anchorId, selection)
  assert.ok(fresh.token)
  assert.notEqual(fresh.token, preview.token)
  const { review: applied } = await call(apply, { ...args, token: fresh.token })
  assert.deepEqual(applied, { applied: true, diff: fresh.diff, conflicts: [] })
  assert.deepEqual(updates, [{ kind: 'checkout', root: folder }])
  const adopted = local.replace('Title', 'Large title').replace('Links', 'Resources')
  assert.equal(read(folder, 'page.txt'), adopted)
  assert.equal(read(left.folder, 'page.txt'), layout)
  assert.equal(read(right.project.folder, 'page.txt'), navigation)
  write(left.folder, 'page.txt', 'Changed alternative\n')
  await denied(review, args)
  assert.equal(read(folder, 'page.txt'), adopted)
  assert.equal(read(folder, 'notes.txt'), 'Private notes\n')
  assert.equal(git('rev-parse', 'HEAD'), head)
  assert.equal(git('branch', '--show-current'), 'main')
  assert.equal(git('ls-files', '--stage'), index)
  assert.deepEqual(await desktop.gitReview(target, file), comment)
})
