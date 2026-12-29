import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { Data } from 'resedit'
import { windowsIcons } from './windows-icons.mjs'

const repository = resolve(import.meta.dirname, '../../..')
const nsisUrl = 'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis%402.0.4/nsis-bundle-3.13.tar.gz'
const nsisSha256 = 'c18e9ad9684cf4c5bbd7b768cbf1b056d40771d7bd9ae1b513346452decf89d2'

async function getCompiler(stage) {
  const response = await fetch(nsisUrl)
  if (!response.ok) throw new Error('Could not download NSIS. HTTP ' + response.status)
  const archive = Buffer.from(await response.arrayBuffer())
  if (createHash('sha256').update(archive).digest('hex') !== nsisSha256) {
    throw new Error('NSIS checksum mismatch. Refusing to extract or run the compiler.')
  }
  await writeFile(join(stage, 'nsis.tar.gz'), archive)
  execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'),
    ['-xzf', 'nsis.tar.gz', 'nsis-bundle/windows'], { cwd: stage, windowsHide: true })
  return join(stage, 'nsis-bundle', 'windows')
}

// Both setup and removal operate on the same explicit list. Never ship local logs,
// overrides or other files left beside a package that has already been run.
async function payload(folder) {
  const files = []
  const dirs = []
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    const path = relative(folder, join(entry.parentPath, entry.name))
    if (entry.isDirectory() && /^(locales|resources(\\app(\\dist)?)?)$/.test(path)) {
      dirs.push(path)
    } else if (entry.isFile() && (
      /^(Graphit\.exe|LICENSE|LICENSES\.chromium\.html|THIRD-PARTY-NOTICES\.txt|version|vk_swiftshader_icd\.json)$/.test(path) ||
      /^(chrome_(100|200)_percent\.pak|resources\.pak|icudtl\.dat|snapshot_blob\.bin|v8_context_snapshot\.bin)$/.test(path) ||
      /^(d3dcompiler_47|dxcompiler|dxil|ffmpeg|libEGL|libGLESv2|vk_swiftshader|vulkan-1)\.dll$/.test(path) ||
      /^locales\\[\w-]+\.pak$/.test(path) ||
      /^resources\\app\\(package\.json|dist\\(icon\.(png|svg)|index\.html|inter-[\w-]+\.woff2|(main|node-runtime|preload)\.cjs|renderer\.(css|js)))$/.test(path)
    )) {
      files.push(path)
    } else {
      throw new Error('Unexpected package entry ' + path)
    }
  }
  for (const file of ['Graphit.exe', 'resources\\app\\dist\\main.cjs', 'THIRD-PARTY-NOTICES.txt']) {
    if (!files.includes(file)) throw new Error('Missing package file ' + file)
  }

  const script = ['!macro Payload action']
  for (const file of files.sort()) {
    if (file !== 'Graphit.exe') script.push(`  !insertmacro \${action} "${file}"`)
  }
  script.push('!macroend', '!macro Extract')
  for (const dir of ['.', ...dirs.sort()]) {
    script.push(`  SetOutPath "$Stage\\new\\${dir}"`)
    for (const file of files.filter(path => dirname(path) === dir)) {
      script.push(`  File "\${PACKAGE}\\${file}"`)
    }
    script.push(`  CreateDirectory "$Stage\\old\\${dir}"`)
  }
  script.push('!macroend', '!macro CreateDirectories')
  for (const dir of dirs) script.push(`  CreateDirectory "$INSTDIR\\${dir}"`)
  script.push('!macroend', '!macro RemoveDirectories')
  for (const dir of dirs.reverse()) script.push(`  RMDir "$INSTDIR\\${dir}"`)
  script.push('!macroend')
  return script.join('\n')
}

export async function buildInstaller(folder, output) {
  if (process.platform !== 'win32') throw new Error('Build the Graphit installer on Windows.')
  if (!folder || !isAbsolute(folder) || /[$"]/.test(folder)) throw new Error('Supply the absolute Graphit package folder.')
  const { version, name, productName, main } = JSON.parse(await readFile(join(import.meta.dirname, '../package.json'), 'utf8'))
  const app = join(folder, 'resources', 'app')
  const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'))
  if (!/^\d+\.\d+\.\d+$/.test(version) || pkg.version !== version || pkg.name !== name ||
      pkg.productName !== productName || pkg.publisher !== 'ADJJ' || pkg.main !== main) {
    throw new Error('Expected the packaged Graphit ' + version + ' desktop app.')
  }
  const list = await payload(folder)
  const ico = new Data.IconFile()
  ico.icons = (await windowsIcons(join(app, 'dist'))).map(data => ({ data }))
  const file = `Graphit-Setup-${version}.exe`
  await mkdir(output, { recursive: true })
  const stage = await mkdtemp(join(output, '.installer-'))
  try {
    const compiler = await getCompiler(stage)
    await writeFile(join(stage, 'graphit.ico'), Buffer.from(ico.generate()))
    await writeFile(join(stage, 'payload.nsh'), list)
    await copyFile(join(import.meta.dirname, 'setup.nsi'), join(stage, 'setup.nsi'))
    execFileSync(join(compiler, 'makensis.exe'), [
      '/V2', '/DVERSION=' + version, '/DPACKAGE=' + resolve(folder), 'setup.nsi',
    ], { cwd: stage, env: { ...process.env, NSISDIR: compiler }, windowsHide: true, stdio: 'inherit' })
    await rename(join(stage, file), join(output, file))
    return join(output, file)
  } finally {
    if (dirname(stage) === output && basename(stage).startsWith('.installer-')) await rm(stage, { recursive: true })
  }
}

if (process.argv[1] && !relative(process.argv[1], import.meta.filename)) {
  if (process.argv.length !== 3) throw new Error('Usage: npm run installer -- <absolute package folder>')
  console.log('Built ' + await buildInstaller(process.argv[2], join(repository, 'release')))
}
