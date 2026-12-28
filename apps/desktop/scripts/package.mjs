import { cp, mkdir, mkdtemp, open, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
// Under ELECTRON_RUN_AS_NODE the bare ESM import resolves to the built-in API.
import electron from 'electron/index.js'
import { Resvg } from '@resvg/resvg-js'
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit'

if (process.platform !== 'win32') throw new Error('Build Graphit.exe on Windows.')
const repository = resolve(import.meta.dirname, '../../..')
const release = join(repository, 'release')
const { name, productName, version, main } = JSON.parse(await readFile('package.json', 'utf8'))
const publisher = 'ADJJ'
const executable = productName + '.exe'

async function releaseDirectory() {
  let output = join(release, productName)
  // Check the executable without truncating it before copying any files into its release.
  try {
    const file = await open(join(output, executable), 'r+')
    await file.close()
  } catch (error) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) {
      output = await mkdtemp(join(release, productName + '-' + version + '-'))
    } else if (error.code !== 'ENOENT') throw error
  }
  return output
}

export async function packageIntermediate(staging, dist) {
  if (productName !== 'Graphit' || main !== 'dist/main.cjs') {
    throw new Error('Intermediate packages require Graphit.exe with the dist/main.cjs entry point.')
  }
  if (!isAbsolute(staging) || !isAbsolute(dist) ||
      /^(?:apps[\\/]desktop[\\/])?(dist|release)([\\/]|$)/i.test(relative(repository, staging))) {
    throw new Error('Expected separate absolute staging and desktop paths.')
  }
  const output = join(staging, 'Graphit')
  await mkdir(output)
  await packageGraphit(output, dist)
}

async function packageGraphit(output, dist) {
  const app = join(output, 'resources', 'app')
  await mkdir(app, { recursive: true })
  // Electron can leave machine-local Crashpad diagnostics beside its executable.
  const debugLog = join(dirname(electron), 'debug.log')
  await cp(dirname(electron), output, {
    recursive: true,
    filter: (path) => path !== electron && path !== debugLog && basename(path) !== 'default_app.asar',
  })
  await cp(dist, join(app, 'dist'), { recursive: true })
  await writeFile(join(app, 'package.json'), JSON.stringify({ name, productName, publisher, version, main }))

  const exe = NtExecutable.from(await readFile(electron), { ignoreCert: true })
  const resources = NtExecutableResource.from(exe)
  const svg = await readFile(join(dist, 'icon.svg'))
  const icons = [16, 32, 48, 64, 128, 256].map((size) => {
    const image = new Resvg(svg, {
      font: { sansSerifFamily: 'Segoe UI' },
      fitTo: { mode: 'width', value: size },
    })
    return Data.RawIconItem.from(image.render().asPng(), size, size, 32)
  })
  for (const group of Resource.IconGroupEntry.fromEntries(resources.entries)) {
    Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, icons)
  }
  for (const info of Resource.VersionInfo.fromEntries(resources.entries)) {
    info.setFileVersion(version)
    info.setProductVersion(version)
    info.setStringValues({ lang: 1033, codepage: 1200 }, {
      FileDescription: productName,
      FileVersion: version,
      ProductName: productName,
      ProductVersion: version,
      OriginalFilename: executable,
      InternalName: executable,
      CompanyName: publisher,
    })
    info.outputToResourceEntries(resources.entries)
  }
  resources.outputResource(exe)
  await writeFile(join(output, executable), Buffer.from(exe.generate()))

  const { packages } = JSON.parse(await readFile(join(repository, 'package-lock.json'), 'utf8'))
  const notices = []
  for (const [path, pkg] of Object.entries(packages)) {
    // The lock also contains workspace manifests and symlinks to the workspaces.
    if (pkg.dev || pkg.link || !/^(?:apps\/desktop\/)?node_modules\//.test(path)) continue
    const packageName = path.split('node_modules/').at(-1)
    if (packageName.startsWith('@types/')) continue
    const directory = join(repository, path)
    const license = (await readdir(directory)).find((file) => /^license(\.|$)/i.test(file))
    if (license) notices.push(packageName + '\n' + await readFile(join(directory, license), 'utf8'))
  }
  await writeFile(join(output, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n\n'))
  console.log('Built ' + resolve(output, executable))
}

if (process.argv[1] && !relative(process.argv[1], import.meta.filename)) {
  if (process.argv.length !== 2) throw new Error('Use build.mjs --intermediate for on-demand packaging.')
  await packageGraphit(await releaseDirectory(), 'dist')
}
