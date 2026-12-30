import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { Resvg } from '@resvg/resvg-js'
import { build } from 'esbuild'

if (process.argv.length !== 2) throw new Error('Usage: npm run build')

const outdir = 'dist'
await mkdir(outdir, { recursive: true })
// A prior desktop build may have left its replacement worker here.
await rm(join(outdir, 'node-runtime.cjs'), { force: true })
for (const path of ['src/index.html', 'assets/icon.svg']) {
  await copyFile(path, join(outdir, basename(path)))
}
const icon = new Resvg(await readFile(join(outdir, 'icon.svg')), {
  font: { sansSerifFamily: 'Segoe UI' },
  fitTo: { mode: 'width', value: 256 },
})
await writeFile(join(outdir, 'icon.png'), icon.render().asPng())

// Project rule discovery can recognize this checkout without publishing its absolute path.
const repository = resolve(import.meta.dirname, '../../..')
const checkout = {
  name: basename(repository),
  id: createHash('sha256').update(process.platform === 'win32' ? repository.toLowerCase() : repository).digest('hex'),
}
const options = { bundle: true, tsconfig: 'tsconfig.json', outdir }
await build({
  ...options,
  entryPoints: ['src/main.ts', 'src/preload.ts'],
  platform: 'node',
  external: ['electron'],
  define: { GRAPHIT_SOURCE_ROOT: JSON.stringify(checkout) },
  target: 'node22',
  outExtension: { '.js': '.cjs' },
})
await build({
  ...options,
  entryPoints: ['src/renderer.tsx'],
  minify: true,
  loader: { '.woff2': 'file' },
  assetNames: '[name]',
  define: { 'process.env.NODE_ENV': '"production"' },
})
