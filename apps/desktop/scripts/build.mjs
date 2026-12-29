import { createHash } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { build } from 'esbuild'

const repository = resolve(import.meta.dirname, '../../..')
const args = process.argv.slice(2)
const [mode, staging, target = 'Graphit', reuse] = args
const desktop = target === 'Graphit' || target === 'Graphit.exe'
if (args.length) {
  const packageOnly = args.length === 4 && target === 'Graphit.exe' && isAbsolute(reuse)
  if ((args.length !== 3 && !packageOnly) || mode !== '--intermediate' || !isAbsolute(staging) ||
      (!desktop && !['main.cjs', 'preload.cjs', 'renderer.js'].includes(target))) {
    throw new Error('Expected --intermediate <absolute staging folder> <Graphit build target> [verified desktop folder].')
  }
  const folder = relative(repository, await realpath(staging))
  if (/^(?:apps[\\/]desktop[\\/])?(dist|release)([\\/]|$)/i.test(folder) || (await readdir(staging)).length) {
    throw new Error('Use an empty staging folder outside dist and release.')
  }
}

const outdir = staging ? join(reuse ?? staging, 'dist') : 'dist'
const inputs = new Set(['scripts/build.mjs', 'tsconfig.json', 'package.json', '../../package.json', '../../package-lock.json'])
if (reuse) {
  // The caller verified this desktop and its inputs. Only the new package goes into staging.
  const paths = JSON.parse(await readFile(join(reuse, 'inputs.json'), 'utf8'))
  for (const path of paths) inputs.add(path)
} else {
  await mkdir(outdir, { recursive: !staging })
  if (desktop) await copyAssets()
  const entries = ['main', 'preload', 'node-runtime'].filter(name => desktop || target === name + '.cjs')
  if (entries.length) await buildNode(entries)
  if (desktop || target === 'renderer.js') {
    await bundle({
      entryPoints: ['src/renderer.tsx'],
      minify: true,
      loader: { '.woff2': 'file' },
      assetNames: '[name]',
      define: { 'process.env.NODE_ENV': '"production"' },
    })
  }
}
if (target === 'Graphit.exe') {
  inputs.add('scripts/package.mjs')
  inputs.add('scripts/windows-icons.mjs')
  const { packageIntermediate } = await import('./package.mjs')
  await packageIntermediate(staging, outdir)
}
if (staging) await writeFile(join(staging, 'inputs.json'), JSON.stringify([...inputs].sort()))

async function bundle(options) {
  const result = await build({ bundle: true, tsconfig: 'tsconfig.json', outdir, metafile: !!staging, ...options })
  if (staging) for (const path of Object.keys(result.metafile.inputs)) inputs.add(path)
  return result
}

async function copyAssets() {
  const { Resvg } = await import('@resvg/resvg-js')
  for (const path of ['src/index.html', 'assets/icon.svg']) {
    inputs.add(path)
    await copyFile(path, join(outdir, basename(path)))
  }
  const icon = new Resvg(await readFile(join(outdir, 'icon.svg')), {
    font: { sansSerifFamily: 'Segoe UI' },
    fitTo: { mode: 'width', value: 256 },
  })
  await writeFile(join(outdir, 'icon.png'), icon.render().asPng())
}

async function buildNode(entries) {
  // Match the developer's checkout without publishing its absolute path.
  const checkout = {
    name: basename(repository),
    id: createHash('sha256').update(process.platform === 'win32' ? repository.toLowerCase() : repository).digest('hex'),
  }
  // Capture exactly the registry esbuild reads, even if a producer edits it mid-build.
  let capabilities
  const { outputFiles } = await bundle({
    entryPoints: entries.map(name => 'src/' + name + '.ts'),
    platform: 'node',
    external: ['electron'],
    define: { GRAPHIT_SOURCE_ROOT: JSON.stringify(checkout) },
    target: 'node22',
    outExtension: { '.js': '.cjs' },
    write: false,
    plugins: [{
      name: 'runtime-capabilities',
      setup(context) {
        context.onLoad({ filter: /[\\/]src[\\/]runtime-capabilities\.json$/ }, async ({ path }) => {
          const contents = await readFile(path, 'utf8')
          capabilities = JSON.parse(contents)
          return { contents, loader: 'json' }
        })
      },
    }],
  })
  for (const file of outputFiles) {
    if (['main.cjs', 'node-runtime.cjs'].includes(basename(file.path))) {
      if (!Array.isArray(capabilities) || !capabilities.every(name => typeof name === 'string')) {
        throw new Error('Missing or invalid bundled Graphit runtime capabilities.')
      }
      const header = '// Graphit runtime capabilities: ' + JSON.stringify(capabilities) + '\n'
      await writeFile(file.path, [header, file.contents])
    } else await writeFile(file.path, file.contents)
  }
}
