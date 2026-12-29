// ../../node_modules/.bin/esbuild tests/desktop-builds.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, watch, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { BuildBackend } from '../src/build-needs'
import { desktopBuilds } from '../src/desktop-builds'
import { graphitCheckout } from '../src/project-rules'

const signal = new AbortController().signal
const artifact = (target: string) => ({ kind: 'artifact' as const, target, producerIds: ['producer'], reason: 'Inspect it.' })
const runtime = (target: string) => ({ ...artifact(target), kind: 'runtime' as const })

// A disposable desktop recipe reports only the inputs used by each target.
// It never invokes the project's compiler, packaging script or release commands.
const recipe = `
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
const [flag, stage, target, reuse] = process.argv.slice(2)
if (flag !== '--intermediate') throw Error()
await appendFile('requests', target + (reuse ? ' from desktop' : '') + '\\n')
const inputs = ['scripts/build.mjs', 'package.json', '../../package.json', '../../package-lock.json', 'tsconfig.json']
const dist = join(stage, 'dist')
const full = target === 'Graphit' || target === 'Graphit.exe'
if (reuse) {
  inputs.push(...JSON.parse(await readFile(join(reuse, 'inputs.json'), 'utf8')))
} else {
  await mkdir(dist)
  if (full || target === 'main.cjs') {
    inputs.push('src/main.ts', 'src/runtime-capabilities.json')
    const names = JSON.parse(await readFile('src/runtime-capabilities.json', 'utf8'))
    await writeFile(join(dist, 'main.cjs'), '// Graphit runtime capabilities: ' + JSON.stringify(names) + '\\nmain')
  }
  if (full || target === 'preload.cjs') {
    inputs.push('src/preload.ts', 'src/shared.ts', '../../node_modules/example/index.js', 'node_modules/local/index.js')
    await writeFile(join(dist, 'preload.cjs'), 'preload')
  }
  if (full || target === 'renderer.js') {
    inputs.push('src/renderer.tsx')
    await writeFile(join(dist, 'renderer.js'), 'renderer')
    await writeFile(join(dist, 'renderer.css'), 'css')
  }
  if (full) {
    inputs.push('src/index.html', 'assets/icon.svg')
    for (const path of ['index.html', 'icon.svg', 'icon.png']) await writeFile(join(dist, path), path)
    if (existsSync('src/node-runtime.ts')) {
      inputs.push('src/node-runtime.ts')
      const registry = await readFile('src/runtime-capabilities.json', 'utf8')
      const worker = await readFile('src/node-runtime.ts', 'utf8')
      await writeFile(join(dist, 'node-runtime.cjs'), '// Graphit runtime capabilities: ' + registry + '\\n' + worker)
    }
  }
}
if (target === 'Graphit.exe') {
  inputs.push('scripts/package.mjs')
  const app = join(stage, 'Graphit', 'resources', 'app')
  await mkdir(app, { recursive: true })
  await cp(reuse ? join(reuse, 'dist') : dist, join(app, 'dist'), { recursive: true })
  await cp('package.json', join(app, 'package.json'))
  for (const path of ['Graphit.exe', 'THIRD-PARTY-NOTICES.txt']) await writeFile(join(stage, 'Graphit', path), path)
}
await writeFile(join(stage, 'inputs.json'), JSON.stringify(inputs))
`

async function fixture(t: TestContext, extra = '') {
  const dir = await mkdtemp(join(tmpdir(), 'graphit-intermediate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const repository = join(dir, 'graphit')
  const root = join(repository, 'apps', 'desktop')
  const other = join(dir, 'graphit-workspace')
  await mkdir(other)
  const profile = join(dir, 'profile')
  const write = async (path: string, text: string) => {
    const file = join(root, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, text)
  }
  for (const path of ['tsconfig.json', '../../package.json', '../../package-lock.json', 'src/main.ts', 'src/shared.ts',
    'src/preload.ts', 'src/renderer.tsx', 'src/index.html', 'scripts/package.mjs', 'assets/icon.svg',
    '../../node_modules/example/index.js', 'node_modules/local/index.js']) await write(path, path)
  await write('package.json', JSON.stringify({ name: '@graphit/desktop', productName: 'Graphit', version: 'test', main: 'dist/main.cjs' }))
  await write('src/runtime-capabilities.json', JSON.stringify(['Preview', 'Compare']))
  await write('scripts/build.mjs', recipe + extra)
  const backend = desktopBuilds(repository, repository, profile)
  const sibling = desktopBuilds(other, repository, profile)
  const app = desktopBuilds(root, repository, profile)
  return { repository, root, profile, write, backend, sibling, app }
}

async function build(backend: BuildBackend, target: string) {
  const need = artifact(target)
  const first = await backend.inspect(need, signal)
  assert.equal(first.verified, undefined)
  await backend.build(first.target, signal)
  const result = await backend.inspect(need, signal)
  assert.deepEqual(result.target, first.target)
  assert.ok(result.verified)
  return result.verified
}

test('only exact local recipes are allowed, and missing capabilities cannot trigger speculative builds', async t => {
  const { backend, repository, root, profile } = await fixture(t)
  assert.ok(backend.loaded('graphit_canvas_progress'))
  assert.ok(!backend.loaded('Preview'))
  await assert.rejects(backend.inspect(runtime('preview'), signal), /source registry/)
  await assert.rejects(backend.inspect(artifact('Graphit.exe --release'), signal), /recipe/)
  const foreign = desktopBuilds(dirname(root), repository, profile)
  const { target } = await backend.inspect(artifact('Graphit'), signal)
  await assert.rejects(foreign.inspect(artifact('Graphit'), signal), /recipe/)
  await assert.rejects(foreign.build(target, signal), /recipe/)
  assert.equal(existsSync(profile), false)
})

test('a release keeps local build support without granting recipes to a different checkout', async t => {
  const { repository, root, profile } = await fixture(t)
  const source = {
    name: basename(repository),
    id: createHash('sha256').update(process.platform === 'win32' ? repository.toLowerCase() : repository).digest('hex'),
  }
  const backend = (folder: string) => desktopBuilds(folder, graphitCheckout(folder, source), profile)
  const need = artifact('Graphit')
  const { target } = await backend(repository).inspect(need, signal)
  for (const folder of [root, join(repository, '..', 'graphit-workspace')]) {
    assert.deepEqual((await backend(folder).inspect(need, signal)).target, target)
  }
  const copy = backend(join(profile, basename(repository)))
  assert.ok(copy.loaded('graphit_canvas_progress'))
  await assert.rejects(copy.inspect(need, signal), /recipe/)
  await assert.rejects(copy.build(target, signal), /recipe/)
  assert.equal(existsSync(profile), false)
})

test('the repo, desktop and workspace share a verified desktop without changing the live registry', async t => {
  const { backend, sibling, app, root } = await fixture(t)
  const first = await backend.inspect(runtime('Preview'), signal)
  const second = await sibling.inspect(runtime('Compare'), signal)
  assert.deepEqual(first.target, second.target)
  await Promise.all([backend.build(first.target, signal), sibling.build(second.target, signal)])
  const desktop = await sibling.inspect(artifact('Graphit'), signal)
  assert.deepEqual(desktop.target, first.target)
  assert.deepEqual(desktop.verified?.capabilities, ['Preview', 'Compare'])
  assert.equal(backend.loaded('Preview'), false)
  const entry = await app.inspect(artifact('renderer.js'), signal)
  assert.equal(entry.verified?.path, join(desktop.verified!.path, 'renderer.js'))
  assert.equal(await readFile(join(root, 'requests'), 'utf8'), 'Graphit\n')
  for (const path of ['release', 'dist']) assert.equal(existsSync(join(root, path)), false)
})

test('workspace metadata, desktop assets and imported local or hoisted files invalidate cached builds', async t => {
  const { backend, write } = await fixture(t)
  const verified = await build(backend, 'Graphit')
  const need = artifact('Graphit')
  for (const path of ['../../package.json', '../../package-lock.json', 'assets/icon.svg',
    '../../node_modules/example/index.js', 'node_modules/local/index.js']) {
    await write(path, 'changed')
    assert.equal((await backend.inspect(need, signal)).verified, undefined, path)
    await write(path, path)
    assert.deepEqual((await backend.inspect(need, signal)).verified, verified, path)
  }
})

test('input evidence cannot traverse out of the hoisted dependency directory', async t => {
  const { backend } = await fixture(t, `
    inputs.push('../../node_modules/../package.json')
    await writeFile(join(stage, 'inputs.json'), JSON.stringify(inputs))
  `)
  const need = artifact('Graphit')
  const { target } = await backend.inspect(need, signal)
  await assert.rejects(backend.build(target, signal), /input list/)
  assert.equal((await backend.inspect(need, signal)).verified, undefined)
})

test('a redirected hoisted dependency cannot supply build evidence', async t => {
  const { backend, repository, root } = await fixture(t, `
    inputs.push('../../node_modules/redirected/main.ts')
    await writeFile(join(stage, 'inputs.json'), JSON.stringify(inputs))
  `)
  await symlink(join(root, 'src'), join(repository, 'node_modules', 'redirected'), 'junction')
  const { target } = await backend.inspect(artifact('Graphit'), signal)
  await assert.rejects(backend.build(target, signal), /redirected/)
})

test('a partial bundle stays valid across unrelated edits but a changed dependency or output prevents reuse', async t => {
  const { backend, sibling, write } = await fixture(t)
  const need = artifact('preload.cjs')
  const before = await build(backend, need.target)
  await write('src/renderer.tsx', 'other edits')
  assert.deepEqual((await sibling.inspect(need, signal)).verified, before)
  await write('src/shared.ts', 'changed dependency')
  assert.equal((await backend.inspect(need, signal)).verified, undefined)
  const after = await build(backend, need.target)
  assert.notEqual(before.path, after.path)
  assert.ok(existsSync(before.path))
  await writeFile(after.path, 'changed')
  assert.equal((await sibling.inspect(need, signal)).verified, undefined)
})

test('packaging can reuse a desktop, preserves the original version and verifies the whole package', async t => {
  const { backend, root, sibling } = await fixture(t)
  const manifest = await readFile(join(root, 'package.json'), 'utf8')
  await build(backend, 'Graphit')
  const result = await build(sibling, 'Graphit.exe')
  assert.ok(result.packaged)
  assert.equal(basename(result.path), 'Graphit.exe')
  assert.equal(await readFile(join(root, 'requests'), 'utf8'), 'Graphit\nGraphit.exe from desktop\n')
  assert.equal(await readFile(join(root, 'package.json'), 'utf8'), manifest)
  await writeFile(join(dirname(result.path), 'resources', 'app', 'dist', 'renderer.css'), 'broken')
  assert.equal((await backend.inspect(artifact('Graphit.exe'), signal)).verified, undefined)
})

test('packaged artifacts stay bound to their profile and current input graph', async t => {
  const { backend, repository, root, profile, write } = await fixture(t)
  const request = artifact('Graphit.exe')
  const other = desktopBuilds(root, repository, join(profile, 'other'))
  const original = await build(backend, request.target)
  assert.equal((await other.inspect(request, signal)).verified, undefined)
  await writeFile(join(dirname(original.path), 'debug.log'), 'Crashpad: startup diagnostic')
  assert.deepEqual((await backend.inspect(request, signal)).verified, original)
  await write('src/shared.ts', 'changed dependency')
  const changed = await build(backend, request.target)
  assert.notEqual(changed.path, original.path)
  await write('src/shared.tsx', 'new source')
  const added = await build(backend, request.target)
  assert.notEqual(added.path, changed.path)
  await writeFile(join(dirname(added.path), 'resources', 'app', 'dist', 'renderer.js'), 'edited after verification')
  assert.equal((await backend.inspect(request, signal)).verified, undefined)
})

test('a stopped or incomplete package cannot satisfy an artifact request', async t => {
  const { backend, profile } = await fixture(t, `
    if (target === 'Graphit.exe') await writeFile(join(stage, 'Graphit', 'Graphit.exe'), '')
  `)
  const request = artifact('Graphit.exe')
  const { target } = await backend.inspect(request, signal)
  await assert.rejects(backend.build(target, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(existsSync(profile), false)
  await assert.rejects(backend.build(target, signal), /incomplete/)
  assert.equal((await backend.inspect(request, signal)).verified, undefined)
})

test('concurrent desktop and packaged requests use the same compiled desktop', async t => {
  const { backend, root, sibling } = await fixture(t)
  await Promise.all([build(backend, 'Graphit.exe'), build(sibling, 'Graphit')])
  assert.equal(await readFile(join(root, 'requests'), 'utf8'), 'Graphit\nGraphit.exe from desktop\n')
})

test('a waiting canvas can stop independently while another canvas is still compiling', async t => {
  const { backend, root, sibling, write } = await fixture(t, `
    import { watch } from 'node:fs/promises'
    const gate = watch('gate')
    const next = gate.next()
    await writeFile('started', 'yes')
    await next
    await gate.return()
  `)
  await write('gate/control', 'hold')
  const { target } = await backend.inspect(artifact('Graphit'), signal)
  const started = (async () => {
    for await (const { filename } of watch(root)) if (filename === 'started') return
  })()
  const owner = backend.build(target, signal)
  await Promise.race([started, owner])
  const controller = new AbortController()
  const waiting = sibling.build(target, controller.signal)
  try {
    assert.equal((await sibling.inspect(artifact('Graphit'), signal)).verified, undefined)
    controller.abort()
    await assert.rejects(waiting, { name: 'AbortError' })
  } finally {
    await write('gate/control', 'finish')
    await owner
  }
  assert.ok((await sibling.inspect(artifact('Graphit'), signal)).verified)
})

test('a modified input list prevents a desktop from supplying incomplete packaging evidence', async t => {
  const { backend, write } = await fixture(t)
  const result = await build(backend, 'Graphit')
  const inputs = join(dirname(result.path), 'inputs.json')
  const list: string[] = JSON.parse(await readFile(inputs, 'utf8'))
  await writeFile(inputs, JSON.stringify(list.filter(path => path !== 'src/shared.ts')))
  assert.equal((await backend.inspect(artifact('Graphit'), signal)).verified, undefined)
  await build(backend, 'Graphit.exe')
  await write('src/shared.ts', 'changed dependency')
  assert.equal((await backend.inspect(artifact('Graphit.exe'), signal)).verified, undefined)
})

test('an unrelated renderer edit during compilation does not invalidate a preload build', async t => {
  const { backend } = await fixture(t, "await writeFile('src/renderer.tsx', 'unrelated edit')")
  await build(backend, 'preload.cjs')
})

test('an edit made while compiling cannot publish evidence under the old fingerprint', async t => {
  const { backend } = await fixture(t, "await writeFile('src/main.ts', 'concurrent edit')")
  const need = runtime('Preview')
  const { target } = await backend.inspect(need, signal)
  await assert.rejects(backend.build(target, signal), /inputs changed/)
  const now = await backend.inspect(need, signal)
  assert.notEqual(now.target.inputKey, target.inputKey)
  assert.equal(now.verified, undefined)
})

test('a replacement must prove that the requested runtime capability was compiled in', async t => {
  const { backend } = await fixture(t, "await writeFile(join(dist, 'main.cjs'), 'old runtime')")
  const need = runtime('Preview')
  const { target } = await backend.inspect(need, signal)
  await assert.rejects(backend.build(target, signal), /runtime capabilities/)
  assert.equal((await backend.inspect(need, signal)).verified, undefined)
})

async function replacement(t: TestContext, capabilities = ['Preview', 'Compare'], editOnStartup = false) {
  const setup = await fixture(t)
  const marker = join(setup.root, 'launched')
  const source = join(setup.root, 'src/node-runtime.ts')
  await setup.write('src/node-runtime.ts', `
    const { parentPort } = require('node:worker_threads')
    const { writeFileSync } = require('node:fs')
    writeFileSync(${JSON.stringify(marker)}, 'yes')
    if (${editOnStartup}) writeFileSync(${JSON.stringify(source)}, 'changed during startup')
    parentPort.on('message', () => parentPort.postMessage({ capabilities: ${JSON.stringify(capabilities)} }))
  `)
  await build(setup.backend, 'Graphit')
  const { verified } = await setup.backend.inspect(runtime('Preview'), signal)
  assert.ok(verified)
  return { ...setup, verified, marker }
}

test('a desktop without a worker can serve artifacts but must be rebuilt once the worker becomes available', async t => {
  const { backend, write } = await fixture(t)
  const verified = await build(backend, 'Graphit')
  await assert.rejects(backend.restart!(verified, ['Preview'], signal), /could not be verified/)
  await write('src/node-runtime.ts', 'new entry')
  const replacement = await build(backend, 'Graphit')
  assert.ok(existsSync(join(replacement.path, 'node-runtime.cjs')))
})

test('only the locally inspected desktop can supply a worker for all requested capabilities', async t => {
  const { backend, repository, root, profile, verified, marker } = await replacement(t)
  const foreign = desktopBuilds(dirname(root), repository, profile)
  await assert.rejects(foreign.restart!(verified, ['Preview'], signal), /recipe/)
  await assert.rejects(backend.restart!(structuredClone(verified), ['Preview'], signal), /could not be verified/)
  await assert.rejects(backend.restart!(verified, ['Preview', 'Missing'], signal), /could not be verified/)
  await assert.rejects(backend.restart!(verified, ['Preview'], AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(existsSync(marker), false)
  const worker = await backend.restart!(verified, ['Preview', 'Compare'], signal)
  t.after(() => worker.close())
  assert.ok(worker.loaded('Preview') && worker.loaded('Compare'))
  assert.equal(backend.loaded('Preview'), false)
  assert.equal(await readFile(join(root, 'requests'), 'utf8'), 'Graphit\n')
})

test('changes to either build inputs or worker bytes block launch after inspection', async t => {
  const { backend, verified, write, marker } = await replacement(t)
  await write('src/shared.ts', 'changed')
  await assert.rejects(backend.restart!(verified, ['Preview'], signal), /could not be verified/)
  await write('src/shared.ts', 'src/shared.ts')
  const worker = join(verified.path, 'node-runtime.cjs')
  await writeFile(worker, (await readFile(worker, 'utf8')) + '\n// modified')
  await assert.rejects(backend.restart!(verified, ['Preview'], signal), /could not be verified/)
  assert.equal(existsSync(marker), false)
})

test('a new worker must demonstrate every required capability and retain current inputs through startup', async t => {
  const partial = await replacement(t, ['Preview'])
  await assert.rejects(partial.backend.restart!(partial.verified, ['Preview', 'Compare'], signal), /lacks a required capability/)
  const changed = await replacement(t, ['Preview'], true)
  await assert.rejects(changed.backend.restart!(changed.verified, ['Preview'], signal), /could not be verified/)
  assert.equal(existsSync(changed.marker), true)
})
