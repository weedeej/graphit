import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LibraryStore } from '../src/library'

export function readCanvasFiles(profile: string, id: string) {
  const folder = join(profile, 'canvases', id)
  const versions = join(folder, 'versions')
  const snapshots = readdirSync(versions).sort().map(name => ({ name, contents: readFileSync(join(versions, name)) }))
  assert.ok(snapshots.length && snapshots.every(snapshot => snapshot.contents.length))
  return { document: readFileSync(join(folder, 'canvas.json')), snapshots }
}

export function damageCanvas(profile: string, id: string) {
  const path = join(profile, 'canvases', id, 'canvas.json')
  const { document, snapshots } = readCanvasFiles(profile, id)
  const partial = document.subarray(0, -1)
  writeFileSync(path, partial)
  return {
    assertPreserved() {
      assert.deepEqual(readCanvasFiles(profile, id), { document: partial, snapshots })
    },
    restore() {
      writeFileSync(path, document)
    },
  }
}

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
