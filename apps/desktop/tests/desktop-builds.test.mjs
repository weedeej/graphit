import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('the desktop build rejects on-demand compilation and packaging without writing outputs', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'graphit-build-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const stage = join(cwd, 'stage')
  await mkdir(stage)
  const script = join(import.meta.dirname, '../scripts/build.mjs')
  for (const args of [['preload.cjs'], ['Graphit'], ['Graphit.exe', join(cwd, 'reuse')]]) {
    const result = spawnSync(process.execPath, [script, '--intermediate', stage, ...args], { cwd, encoding: 'utf8' })
    assert.ok(result.status, result.error?.message)
    assert.match(result.stderr, /Usage: npm run build/)
    assert.deepEqual(await readdir(cwd, { recursive: true }), ['stage'])
  }
})
