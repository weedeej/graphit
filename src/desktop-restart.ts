import { spawn } from 'node:child_process'
import { dirname, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { app } from 'electron'
import { BuildError } from './build-needs'
import { verifiedDesktop, type DesktopBuild } from './desktop-builds'

declare const GRAPHIT_SOURCE_ROOT: string
const buildSwitch = 'graphit-build'
const wrongBuild = 'The running Graphit desktop does not match the verified build.'

// The old desktop keeps its lock and can report an error until the replacement
// has verified itself. In particular, never pass the continuation on argv to
// an executable whose startup has not yet been confirmed.
export async function launchDesktop(build: DesktopBuild, userData: string, token: string | undefined, signal: AbortSignal) {
  const current = await verifiedDesktop(GRAPHIT_SOURCE_ROOT, userData, signal)
  if (!isDeepStrictEqual(build, current) || !relative(process.execPath, current.path)) throw new BuildError(wrongBuild)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  signal.throwIfAborted()
  const child = spawn(current.path, ['--user-data-dir=' + userData, '--' + buildSwitch + '=' + current.proof], {
    env, windowsHide: true, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      // An already queued grant must be withdrawn before closing the pipe.
      if (child.connected) child.send('cancel')
      fail(signal.reason)
    }
    const fail = (error: unknown) => {
      signal.removeEventListener('abort', abort)
      if (child.connected) child.disconnect()
      reject(error)
    }
    const closed = () => fail(new BuildError('The replacement Graphit desktop closed before startup was confirmed.'))
    child.once('error', fail)
    child.once('exit', closed)
    child.once('disconnect', closed)
    signal.addEventListener('abort', abort, { once: true })
    child.once('message', message => {
      if (!isDeepStrictEqual(message, { build: current, userData, pid: child.pid })) return fail(new BuildError(wrongBuild))
      if (!child.connected || signal.aborted) return closed()
      child.send({ token: token ?? '' }, error => {
        if (error) return fail(error)
        if (!child.connected || signal.aborted) return closed()
        signal.removeEventListener('abort', abort)
        child.off('exit', closed)
        child.off('disconnect', closed)
        child.unref()
        resolve()
      })
    })
  })
}

export function confirmDesktop(root: string, userData: string, commandLine: Electron.CommandLine) {
  const proof = commandLine.getSwitchValue(buildSwitch)
  if (!proof) return
  if (!process.send || !process.connected) return Promise.reject(new BuildError('Missing Graphit restart connection.'))
  return acceptDesktop(root, userData, commandLine, proof)
}

async function acceptDesktop(root: string, userData: string, commandLine: Electron.CommandLine, proof: string) {
  await app.whenReady()
  const build = await verifiedDesktop(root, userData, new AbortController().signal)
  const entry = join(dirname(build.path), 'resources', 'app', 'dist', 'main.cjs')
  if (proof !== build.proof || relative(build.path, process.execPath) || relative(entry, __filename) ||
      commandLine.getSwitchValue('graphit-restart') || !process.connected) throw new BuildError(wrongBuild)
  return new Promise<DesktopBuild>((resolve, reject) => {
    let token: string | undefined
    const receive = (message: unknown) => {
      if (typeof message === 'object' && message && 'token' in message && typeof message.token === 'string') {
        token = message.token
      } else token = undefined
    }
    process.on('message', receive)
    // Only the parent exiting releases this process to open the profile.
    process.once('disconnect', () => {
      process.off('message', receive)
      if (token === undefined) return reject(new Error('Graphit cancelled the desktop restart.'))
      if (token) commandLine.appendSwitch('graphit-restart', token)
      resolve(build)
    })
    process.send!({ build, userData, pid: process.pid }, (error: Error | null) => {
      if (error) reject(error)
    })
  })
}
