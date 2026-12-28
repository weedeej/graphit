import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LibraryStore } from '../src/library'

export function assertUnavailableCanvas(profile: string, id: string) {
  const path = join(profile, 'canvases', id, 'canvas.json')
  const contents = readFileSync(path)
  const store = new LibraryStore(profile)
  assert.ok(!store.data.canvases.some(canvas => canvas.id === id))
  assert.ok(!store.data.tabs.includes(id))
  assert.notEqual(store.data.activeId, id)
  assert.throws(() => store.canvas(id), /unavailable/i)
  assert.throws(() => store.begin(id, 'resume'), /unavailable/i)
  assert.deepEqual(readFileSync(path), contents)
  assert.ok(JSON.parse(readFileSync(join(profile, 'library.json'), 'utf8')).canvases.includes(id))
  return store
}
