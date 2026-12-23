import { cp, mkdir, mkdtemp, open, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import electron from 'electron'
import { Resvg } from '@resvg/resvg-js'
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit'

if (process.platform !== 'win32') throw new Error('Build Graphit.exe on Windows.')
const { name, productName, version, main } = JSON.parse(await readFile('package.json', 'utf8'))
const executable = productName + '.exe'
let output = join('release', productName)
// Check the executable without truncating it before copying any files into its release.
try {
  const file = await open(join(output, executable), 'r+')
  await file.close()
} catch (error) {
  if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) {
    output = await mkdtemp(join('release', productName + '-' + version + '-'))
  } else if (error.code !== 'ENOENT') throw error
}
const app = join(output, 'resources', 'app')
await mkdir(app, { recursive: true })
await cp(dirname(electron), output, {
  recursive: true,
  filter: (path) => path !== electron && basename(path) !== 'default_app.asar',
})
await cp('dist', join(app, 'dist'), { recursive: true })
await writeFile(join(app, 'package.json'), JSON.stringify({ name, productName, version, main }))

const exe = NtExecutable.from(await readFile(electron), { ignoreCert: true })
const resources = NtExecutableResource.from(exe)
const svg = await readFile('dist/icon.svg')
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
    CompanyName: productName,
  })
  info.outputToResourceEntries(resources.entries)
}
resources.outputResource(exe)
await writeFile(join(output, executable), Buffer.from(exe.generate()))

const { packages } = JSON.parse(await readFile('package-lock.json', 'utf8'))
const notices = []
for (const [path, pkg] of Object.entries(packages)) {
  if (!path || pkg.dev || path.startsWith('node_modules/@types/')) continue
  const license = (await readdir(path)).find((file) => /^license(\.|$)/i.test(file))
  if (license) notices.push(path.slice('node_modules/'.length) + '\n' + await readFile(join(path, license), 'utf8'))
}
await writeFile(join(output, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n\n'))
console.log('Built ' + resolve(output, executable))
