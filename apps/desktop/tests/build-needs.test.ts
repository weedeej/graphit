// node_modules/.bin/esbuild tests/build-needs.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BuildError, BuildNeeds, type BuildBackend, type BuildDecision, type BuildTarget, type VerifiedBuild,
} from '../src/build-needs'
import type { ChildNeed } from '../src/child-needs'
import { example } from './example.mjs'

const source = { kind: 'source', producerIds: ['docs'], reason: 'Check the text.' } satisfies ChildNeed
const artifact = { ...source, kind: 'artifact', target: 'preview', reason: 'Test preview.' } satisfies ChildNeed
const runtime = { ...artifact, kind: 'runtime', target: 'Navigation', producerIds: ['docs', 'structure'] } satisfies ChildNeed
const target: BuildTarget = { target: 'desktop', inputKey: 'current', packaged: false }
const output: VerifiedBuild = { ...target, path: 'intermediate/desktop', capabilities: [runtime.target] }

function setup(needs: ChildNeed[], backend?: BuildBackend, sibling?: ChildNeed[]) {
  const graph = structuredClone(example)
  const child = graph.nodes.find(node => node.id === 'overview')!
  child.needs = needs
  if (sibling) {
    graph.nodes.push({ ...child, id: 'other', needs: sibling })
    graph.edges.push({ source: 'docs', target: 'other' }, { source: 'structure', target: 'other' })
  }
  const done = new Set<string>()
  const abort = new AbortController()
  const snapshots: BuildDecision[][] = []
  const manager = new BuildNeeds(graph, graph.nodes, done, abort.signal, backend, decisions => snapshots.push(decisions))
  return { manager, done, abort, snapshots, latest: () => snapshots.at(-1)! }
}

function workspace() {
  let verified: VerifiedBuild | undefined
  const builds: BuildTarget[] = []
  const backend: BuildBackend = {
    loaded: () => false,
    inspect: async () => ({ target, verified }),
    build: async requested => {
      builds.push(requested)
      verified = { ...output, ...requested }
    },
  }
  return { backend, builds, discard() { verified = undefined } }
}

test('source-only children need no backend and unreviewed needs never request a build', async () => {
  const { manager, done, latest } = setup([source])
  await manager.start()
  assert.equal(await manager.ready('overview'), false)
  done.add('docs')
  assert.equal(await manager.ready('overview'), true)
  assert.equal(latest()[0].state, 'satisfied')
  const graph = structuredClone(example)
  const child = graph.nodes.find(node => node.id === 'overview')!
  child.needs = [artifact]
  child.pending = true
  const { backend, builds } = workspace()
  const snapshots: BuildDecision[][] = []
  const review = new BuildNeeds(graph, graph.nodes, done, new AbortController().signal, backend, d => snapshots.push(d))
  await review.start()
  assert.deepEqual(snapshots, [])
  assert.deepEqual(builds, [])
})

test('the canvas distinguishes an existing artifact from a missing build before producers finish', async () => {
  const { backend, builds } = workspace()
  const archive = { ...artifact, target: 'archive' }
  backend.inspect = async need => need.target === archive.target
    ? { target: { ...target, packaged: true } } : { target, verified: output }
  const { manager, latest } = setup([archive, artifact], backend)
  await manager.start()
  assert.deepEqual(latest().map(d => d.state), ['build', 'waiting'])
  assert.deepEqual(latest()[1].build, output)
  assert.equal(await manager.ready('overview'), false)
  assert.deepEqual(builds, [])
})

test('siblings sharing a target build together, verify separately and reuse it while inputs match', async () => {
  const { backend, builds, discard } = workspace()
  const other = { ...artifact, producerIds: ['structure'], reason: 'Inspect the generated file.' }
  const { manager, snapshots, latest, done } = setup([artifact], backend, [other])
  await manager.start()
  done.add('docs').add('structure')
  assert.deepEqual(await Promise.all([manager.ready('overview'), manager.ready('other')]), [true, true])
  assert.equal(await manager.ready('other'), true)
  assert.deepEqual(builds, [target])
  assert.ok(snapshots.some(list => list.some(d => d.state === 'building')))
  assert.deepEqual(latest().map(d => d.build), [output, output])
  assert.deepEqual(snapshots[0].map(d => d.state), ['build', 'build'])
  const changed = { ...target, inputKey: 'changed' }
  const inspect = backend.inspect
  backend.inspect = async (...args) => ({ ...await inspect(...args), target: changed })
  assert.equal(await manager.ready('other'), true)
  assert.deepEqual(builds, [target, changed])
  assert.equal(latest()[1].build?.inputKey, 'changed')
  discard()
  assert.equal(await manager.ready('overview'), true)
  assert.deepEqual(builds, [target, changed, changed])
})

test('a late missing result shares the completed build or failure of its sibling', async () => {
  for (const succeeds of [true, false]) {
    const { backend, builds } = workspace()
    const other = { ...artifact, reason: 'Inspect the preview.' }
    const { manager, done } = setup([artifact], backend, [other])
    await manager.start()
    done.add('docs')
    let release!: () => void
    const delay = new Promise<void>(resolve => { release = resolve })
    const inspect = backend.inspect
    backend.inspect = async (need, signal) => {
      const snapshot = await inspect(need, signal)
      if (need.reason === other.reason) await delay
      return snapshot
    }
    if (!succeeds) backend.build = async request => {
      builds.push(request)
      throw new Error()
    }
    const late = manager.ready('other')
    assert.equal(await manager.ready('overview'), succeeds)
    release()
    assert.equal(await late, succeeds)
    assert.deepEqual(builds, [target])
  }
})

test('a slower build cannot release a child using an artifact whose inputs just changed', async () => {
  const { backend, builds } = workspace()
  const archive = { ...artifact, target: 'archive' }
  const packaged = { ...target, packaged: true }
  backend.inspect = async need => {
    if (need.target === archive.target) return { target: packaged, verified: builds.length ? { ...output, ...packaged } : undefined }
    return { target: builds.length ? { ...target, inputKey: 'changed' } : target, verified: output }
  }
  const { manager, done, latest } = setup([artifact, archive], backend)
  await manager.start()
  done.add('docs')
  assert.equal(await manager.ready('overview'), false)
  assert.equal(latest()[0].state, 'failed')
  assert.equal(latest()[0].build, undefined)
  assert.deepEqual(builds, [packaged])
})

test('only an explicit packaged artifact requests packaging, with separate verification', async () => {
  const { backend, builds } = workspace()
  const archive = { ...artifact, target: 'archive' }
  const packaged = { ...target, packaged: true }
  backend.inspect = async need => {
    const request = need.target === archive.target ? packaged : target
    const verified = builds.includes(request) ? { ...output, ...request } : undefined
    return { target: request, verified }
  }
  const { manager, done } = setup([artifact, archive], backend)
  await manager.start()
  done.add('docs')
  assert.equal(await manager.ready('overview'), true)
  assert.deepEqual(builds, [target, packaged])
})

test('a pending runtime anticipates a restart and confirms only a verified replacement after every producer', async () => {
  const { backend, builds } = workspace()
  backend.inspect = async () => ({ target, verified: output })
  const { manager, done, latest } = setup([runtime], backend)
  await manager.start()
  assert.equal(latest()[0].state, 'anticipated')
  done.add('docs')
  assert.equal(await manager.ready('overview'), false)
  assert.equal(latest()[0].state, 'anticipated')
  done.add('structure')
  assert.equal(await manager.ready('overview'), false)
  assert.equal(latest()[0].state, 'confirmed')
  assert.deepEqual(latest()[0].build, output)
  backend.loaded = capability => capability === runtime.target
  assert.equal(await manager.ready('overview'), true)
  assert.equal(latest()[0].state, 'satisfied')
  assert.equal(latest()[0].build, undefined)
  assert.deepEqual(builds, [])
})

test('one new build releases the artifact consumer but leaves the runtime consumer waiting for a restart', async () => {
  const { backend, builds } = workspace()
  const { manager, done, latest } = setup([artifact], backend, [runtime])
  await manager.start()
  done.add('docs').add('structure')
  assert.deepEqual(await Promise.all([manager.ready('overview'), manager.ready('other')]), [true, false])
  assert.deepEqual(builds, [target])
  assert.deepEqual(latest().map(d => d.state), ['satisfied', 'confirmed'])
  assert.deepEqual(latest().map(d => d.build), [output, output])
})

test('an unavailable live probe is a failure, and the next check can recover without building', async () => {
  const { backend, builds } = workspace()
  backend.loaded = () => { throw new Error('sensitive diagnostic') }
  const { manager, done, latest } = setup([runtime], backend)
  await manager.start()
  assert.equal(latest()[0].state, 'failed')
  assert.doesNotMatch(latest()[0].reason, /sensitive/)
  backend.loaded = () => true
  done.add('docs').add('structure')
  assert.equal(await manager.ready('overview'), true)
  assert.equal(latest()[0].state, 'satisfied')
  assert.deepEqual(builds, [])
})

test('a capability lost while building another target gets its own verified replacement before dispatch', async () => {
  const { backend, builds } = workspace()
  const renderer = { ...target, target: 'renderer' }
  backend.loaded = () => !builds.includes(renderer)
  backend.inspect = async need => {
    const request = need.kind === 'runtime' ? target : renderer
    return { target: request, verified: builds.includes(request) ? { ...output, ...request } : undefined }
  }
  const { manager, done, latest } = setup([runtime, artifact], backend)
  await manager.start()
  done.add('docs').add('structure')
  assert.equal(await manager.ready('overview'), false)
  assert.deepEqual(latest().map(d => d.state), ['confirmed', 'satisfied'])
  assert.deepEqual(latest()[0].build, output)
  assert.deepEqual(builds, [renderer, target])
})

test('live capabilities win before dispatch, even during inspection or a failed build', async () => {
  for (const when of ['initial', 'inspect', 'build']) {
    const { backend, builds } = workspace()
    let live = when === 'initial'
    backend.loaded = () => live
    backend.inspect = async () => {
      if (when === 'inspect') live = true
      return { target }
    }
    backend.build = async request => {
      builds.push(request)
      live = true
      throw new Error('obsolete work')
    }
    const { manager, done, latest } = setup([runtime], backend)
    await manager.start()
    done.add('docs').add('structure')
    assert.equal(await manager.ready('overview'), true)
    assert.equal(latest()[0].state, 'satisfied')
    assert.deepEqual(builds, when === 'build' ? [target] : [])
  }
})

test('a replacement with changed inputs, wrong packaging or missing capability cannot confirm a restart', async () => {
  for (const changed of [{ inputKey: 'other' }, { target: 'another' }, { packaged: true }, { capabilities: [] }]) {
    const { backend, builds } = workspace()
    backend.inspect = async () => builds.length ? { target: { ...target, ...changed }, verified: { ...output, ...changed } }
      : { target }
    const { manager, done, latest } = setup([runtime], backend)
    await manager.start()
    done.add('docs').add('structure')
    assert.equal(await manager.ready('overview'), false)
    assert.equal(latest()[0].state, 'failed')
    assert.equal(latest()[0].build, undefined)
  }
})

test('project declarations wait for every producer without claiming an artifact or runtime is verified', async () => {
  const { manager, done, latest } = setup([source, artifact, runtime])
  await manager.start()
  done.add('docs')
  assert.equal(await manager.ready('overview'), false)
  assert.equal(manager.admit('overview'), false)
  done.add('structure')
  assert.equal(await manager.ready('overview'), true)
  assert.equal(manager.admit('overview'), undefined)
  assert.deepEqual(latest().map(d => [d.need, d.state, d.build]), [
    [source, 'satisfied', undefined], [artifact, 'declared', undefined], [runtime, 'declared', undefined],
  ])
})

test('unsupported declarations and failed builds stay blocked with an explicit backend and publish only user-facing diagnostics', async () => {
  for (const error of [new BuildError('Unknown target.'), new Error('secret command output')]) {
    const { backend } = workspace()
    backend.build = async () => { throw error }
    const { manager, done, latest } = setup([artifact], backend)
    await manager.start()
    done.add('docs')
    assert.equal(await manager.ready('overview'), false)
    assert.equal(latest()[0].state, 'failed')
    assert.doesNotMatch(latest()[0].reason, /secret/)
    if (error instanceof BuildError) assert.equal(latest()[0].reason, error.message)
  }
})

test('a stopped build cannot publish a late decision or release a child', async () => {
  const { backend } = workspace()
  const { manager, done, latest, abort } = setup([artifact], backend)
  await manager.start()
  done.add('docs')
  backend.build = async () => { abort.abort() }
  assert.equal(await manager.ready('overview'), false)
  assert.equal(latest()[0].state, 'building')
})
