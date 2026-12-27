// Run from graphit-prototype with node --test tests/desktop-startup.test.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import electron from 'electron'
import { build } from 'esbuild'

// Exercise the real Electron parent and packaged replacement, with no live
// provider or saved canvases.
async function desktop() {
  const { app, BrowserWindow } = require('electron')
  const { appendFileSync, existsSync, writeFileSync } = require('node:fs')
  const { dirname, join } = require('node:path')
  const { confirmDesktop, launchDesktop } = require('./desktop-restart')
  const { prepareDesktop, verifiedDesktop } = require('./desktop-builds')
  const profile = app.commandLine.getSwitchValue('user-data-dir')
  app.setPath('userData', profile)
  try {
    if (app.isPackaged) {
      // Crashpad can emit a diagnostic during the transition, after the
      // parent has verified this executable but before the child confirms it.
      appendFileSync(join(dirname(process.execPath), 'debug.log'), 'Crashpad: startup diagnostic\n')
      const build = await confirmDesktop(GRAPHIT_SOURCE_ROOT, profile, app.commandLine)
      if (!build || !app.requestSingleInstanceLock()) throw new Error('Replacement did not take ownership')
      const token = app.commandLine.getSwitchValue('graphit-restart')
      const win = new BrowserWindow({ show: false, title: 'Graphit restart fixture' })
      const ready = require('node:events').once(win, 'ready-to-show')
      await win.loadFile(join(__dirname, 'index.html'))
      await ready
      win.show()
      if (!win.isVisible()) throw new Error('The resumed desktop is hidden')
      // Diagnostic output must not exempt changes to the delivered code.
      appendFileSync(join(__dirname, 'renderer.js'), '\n// changed after packaging\n')
      await require('node:assert/strict').rejects(
        verifiedDesktop(GRAPHIT_SOURCE_ROOT, profile, new AbortController().signal), /could not be verified/)
      writeFileSync(join(profile, 'resumed'), JSON.stringify({ path: process.execPath, token }))
    } else {
      await app.whenReady()
      if (!app.requestSingleInstanceLock()) throw new Error('Profile already in use')
      const { signal } = new AbortController()
      const current = await prepareDesktop(GRAPHIT_SOURCE_ROOT, profile, signal)
      if (existsSync(join(dirname(current.path), 'debug.log'))) throw new Error('Packaged a local Electron log')
      writeFileSync(join(profile, 'expected'), current.path)
      await launchDesktop(current, profile, 'fixture-continuation', signal)
      app.releaseSingleInstanceLock()
    }
    app.quit()
  } catch (error) {
    writeFileSync(join(profile, app.isPackaged ? 'child-error' : 'parent-error'), error.message)
    app.quit()
  }
}

test('a checked restart resumes on the verified desktop even when Crashpad writes debug.log', async t => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'graphit-restart-'))
  const profile = join(root, 'profile')
  const folder = join(root, 'graphit-prototype')
  const modules = join(folder, 'node_modules')
  t.after(() => {
    if (existsSync(modules)) unlinkSync(modules)
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  })
  mkdirSync(profile)
  for (const path of ['src', 'scripts/build.mjs', 'scripts/package.mjs', 'package.json', 'package-lock.json',
    'tsconfig.json', '../graphit/assets/icon.svg']) cpSync(path, join(folder, path), { recursive: true })
  symlinkSync(realpathSync.native('node_modules'), modules, 'junction')
  writeFileSync(join(folder, 'src/main.ts'), '(' + desktop.toString() + ')()')
  writeFileSync(join(folder, 'src/renderer.tsx'), 'import "./editor.css"; console.log("fixture")')
  const main = join(root, 'parent.cjs')
  await build({
    entryPoints: [join(folder, 'src/main.ts')],
    platform: 'node', bundle: true, outfile: main,
    external: ['electron'], define: { GRAPHIT_SOURCE_ROOT: JSON.stringify(folder) },
  })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  execFileSync(electron, [main, '--user-data-dir=' + profile], { env, windowsHide: true, timeout: 30_000 })
  const result = join(profile, 'resumed')
  const errors = ['parent-error', 'child-error'].map(name => join(profile, name))
  await t.waitFor(() => assert.ok(existsSync(result) || errors.some(name => existsSync(name))), { timeout: 30_000 })
  const failures = errors.filter(file => existsSync(file)).map(file => readFileSync(file, 'utf8'))
  if (failures.length) assert.fail(failures.join('\n'))
  const path = readFileSync(join(profile, 'expected'), 'utf8')
  assert.deepEqual(JSON.parse(readFileSync(result, 'utf8')), { path, token: 'fixture-continuation' })
})
