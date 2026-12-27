// node scripts/bridge-restart.mjs <absolute path to the 0.1.28 Graphit.exe>
// Restore resources/app/package.json's main to "dist/main.cjs" to uninstall.
import { readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { build } from 'esbuild'

const [path, ...extra] = process.argv.slice(2)
if (!path || !isAbsolute(path) || extra.length) throw new Error('Specify an absolute path to Graphit.exe.')
const executable = await realpath(path)
const app = join(dirname(executable), 'resources', 'app')
const manifest = join(app, 'package.json')
const original = await readFile(manifest, 'utf8')
const metadata = JSON.parse(original)
if (basename(executable) !== 'Graphit.exe' || metadata.name !== 'graphit-prototype' ||
    metadata.productName !== 'Graphit' || metadata.version !== '0.1.28' || metadata.main !== 'dist/main.cjs') {
  throw new Error('This bridge is only for the original Graphit 0.1.28 launcher.')
}
await realpath(join(app, metadata.main))
const root = dirname(import.meta.dirname)
const { outputFiles } = await build({
  absWorkingDir: root, entryPoints: ['src/legacy-restart.ts'], platform: 'node', target: 'node22',
  define: { GRAPHIT_SOURCE_ROOT: JSON.stringify(root) }, external: ['electron', './main.cjs'],
  bundle: true, write: false,
})
// Leave the old app entry intact. Publish the new entry only after the bridge
// is complete, without replacing an existing bridge or a changed manifest.
const main = 'dist/legacy-restart.cjs'
await writeFile(join(app, main), outputFiles[0].contents, { flag: 'wx' })
if (await readFile(manifest, 'utf8') !== original) throw new Error('The Graphit launcher changed during setup.')
const next = manifest + '.bridge'
await writeFile(next, JSON.stringify({ ...metadata, main }), { flag: 'wx' })
await rename(next, manifest)
