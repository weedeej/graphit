// node_modules/.bin/esbuild tests/canvas-build-progress.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { BuildDecision } from '../src/build-needs'
import { LibraryStore } from '../src/library'
import { LiveCanvases } from '../src/live-canvases'
import { example } from './example.mjs'

const runtime = {
  kind: 'runtime' as const, target: 'preview', producerIds: ['docs', 'structure'], reason: 'Exercise the preview.',
}
const artifact = { kind: 'artifact' as const, target: 'guide', producerIds: ['docs'], reason: 'Review the guide.' }
const anticipated: BuildDecision = { childId: 'overview', need: runtime, state: 'anticipated', reason: 'Preview missing.' }
const confirmed: BuildDecision = { ...anticipated, state: 'confirmed', reason: 'Replacement verified.' }
const failed: BuildDecision = { childId: 'check', need: artifact, state: 'failed', reason: 'Guide unavailable.' }
const build = { target: 'desktop', inputKey: 'private-input', path: 'private-path', capabilities: ['preview'], packaged: false }

for (const source of [undefined, { canvasId: 'editor', nodeId: 'plan' }]) {
  const caller = source ? 'A node' : 'Quick Chat'

  test(caller + ' can refresh build decisions only with a whole-canvas mention in the same project', async t => {
    const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-canvas-progress-')))
    t.after(() => rmSync(profile, { recursive: true, force: true }))
    const store = new LibraryStore(profile)
    const canvas = store.newCanvas(store.openProject(profile).project.id)
    const { id, projectId } = canvas
    const graph = structuredClone(example)
    const overview = graph.nodes.find(node => node.id === 'overview')!
    overview.needs = [runtime]
    graph.nodes.push({ ...overview, id: 'check', needs: [artifact] })
    graph.edges.push({ source: 'docs', target: 'check' })
    store.edit(id, graph)
    store.begin(id, 'run')
    const { dispatchId } = canvas.run!
    const publish = (decisions: BuildDecision[]) => store.publishBuildDecisions(id, dispatchId, decisions)
    const live = new LiveCanvases(() => store.data.canvases, () => assert.fail(), () => assert.fail())
    const mention = { id, start: 0, end: 9 }
    const tool = 'graphit_canvas_progress'
    const call = live.forMentions(projectId, [mention], source)!
    const refresh = (nodeId?: string) => call(tool, { canvasId: id, ...(nodeId && { nodeId }) }) as Promise<{
      buildDecisions?: BuildDecision[]; nodes: { nodeId: string }[]
    }>
    assert.ok(!('buildDecisions' in await refresh()))
    publish([anticipated])
    for (const denied of [
      live.forMentions(projectId, [], source),
      live.forMentions(projectId, [{ ...mention, nodeId: 'docs' }], source),
      live.forMentions('another-project', [mention], source),
    ]) await assert.rejects(denied!(tool, { canvasId: id, nodeId: 'docs' }), /unavailable/)
    assert.deepEqual((await refresh('docs')).buildDecisions, [anticipated])

    for (const nodeId of ['files', 'docs', 'structure']) {
      store.checkpoint(id, { nodeId, status: 'completed', output: 'Done.' })
    }
    publish([{ ...confirmed, build }, failed])
    const before = structuredClone(canvas)
    const all = await refresh()
    assert.deepEqual(all.buildDecisions, [confirmed, failed])
    assert.ok(all.nodes.every(node => !('buildDecisions' in node)))
    assert.doesNotMatch(JSON.stringify(all), /private-input|private-path/)
    assert.deepEqual((await refresh('docs')).buildDecisions, [confirmed, failed])
    assert.deepEqual((await refresh('structure')).buildDecisions, [confirmed])
    assert.deepEqual((await refresh('overview')).buildDecisions, [confirmed])
    assert.deepEqual((await refresh('check')).buildDecisions, [failed])
    assert.ok(!('buildDecisions' in await refresh('files')))
    await assert.rejects(call(tool, { canvasId: id, restart: true }), /Invalid/)
    assert.deepEqual(await refresh(), all)
    assert.deepEqual(canvas, before)
    store.stop(id)
    assert.ok(!('buildDecisions' in await refresh()))
  })
}
