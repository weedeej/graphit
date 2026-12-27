import { app, dialog } from 'electron'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { prepareDesktop } from './desktop-builds'
import { launchDesktop } from './desktop-restart'
import { LibraryStore } from './library'

declare const GRAPHIT_SOURCE_ROOT: string

// The 0.1.28 launcher can only reopen itself with a signed continuation.
// Intercept that re-entry before the old desktop can dispatch another task.
const token = app.commandLine.getSwitchValue('graphit-restart')
const profile = app.commandLine.getSwitchValue('user-data-dir') || join(app.getPath('appData'), 'graphit-prototype')
const recovery = join(profile, 'desktop-recovery')
if (!token && !existsSync(recovery)) require('./main.cjs')
else {
  app.setPath('userData', resolve(profile))
  if (app.requestSingleInstanceLock()) void transfer(app.getPath('userData'))
  else app.quit()
}

async function transfer(userData: string) {
  const controller = new AbortController()
  app.once('before-quit', () => controller.abort())
  let store: LibraryStore | undefined
  let failure = 'The saved Graphit restart could not be verified.'
  try {
    await app.whenReady()
    // A failed transfer can leave a new-format receipt the old app cannot
    // read. A manual launch retries opening the new app with no continuation.
    if (token && !existsSync(join(userData, 'app-restart.json'))) throw new Error(failure)
    store = new LibraryStore(userData, GRAPHIT_SOURCE_ROOT)
    if (token && !store.legacyAppRestart(token)) throw new Error(failure)
    if (token) writeFileSync(recovery, '', { flag: 'a' })
    failure = 'The new Graphit desktop could not be built or verified.'
    const build = await prepareDesktop(GRAPHIT_SOURCE_ROOT, userData, controller.signal)
    failure = 'The Graphit restart checkpoint changed.'
    if (token && !store.bindLegacyAppRestart(token, build)) throw new Error(failure)
    failure = 'The new Graphit desktop could not be started or confirmed.'
    await launchDesktop(build, userData, token || undefined, controller.signal)
    try { rmSync(recovery, { force: true }) } catch (error) { console.error(error) }
    app.releaseSingleInstanceLock()
    app.quit()
  } catch (error) {
    if (controller.signal.aborted) return
    try { store?.cancelAppRestart() } catch (cleanup) { console.error(cleanup) }
    console.error(error)
    dialog.showErrorBox('Graphit restart failed', failure + ' Reopen Graphit to recover the checkpoint.')
    app.quit()
  }
}
