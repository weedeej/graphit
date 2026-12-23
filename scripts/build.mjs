import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Resvg } from '@resvg/resvg-js'
import { build } from 'esbuild'

await mkdir('dist', { recursive: true })
await copyFile('src/index.html', 'dist/index.html')
await copyFile('../graphit/assets/icon.svg', 'dist/icon.svg')
const icon = new Resvg(await readFile('dist/icon.svg'), {
  font: { sansSerifFamily: 'Segoe UI' },
  fitTo: { mode: 'width', value: 256 },
})
await writeFile('dist/icon.png', icon.render().asPng())

await build({
  entryPoints: ['src/main.ts', 'src/preload.ts'],
  bundle: true,
  platform: 'node',
  external: ['electron'],
  define: { GRAPHIT_SOURCE_ROOT: JSON.stringify(dirname(import.meta.dirname)) },
  target: 'node22',
  outdir: 'dist',
  outExtension: { '.js': '.cjs' },
})
await build({
  entryPoints: ['src/renderer.tsx'],
  bundle: true,
  minify: true,
  outdir: 'dist',
  loader: { '.woff2': 'file' },
  assetNames: '[name]',
  define: { 'process.env.NODE_ENV': '"production"' },
})
