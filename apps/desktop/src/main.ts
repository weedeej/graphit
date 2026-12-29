import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, protocol, safeStorage, session, shell, webFrameMain } from 'electron'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createApplication, errorMessage } from './application'
import { BrowserPreviews, previewScheme } from './browser-preview'
import { ExternalTargetError } from './external-targets'
import { createGitHubUpdates } from './github-updates'
import { installPreviewInspection } from './preview-inspection'
import type { GraphitSource } from './project-rules'

declare const GRAPHIT_SOURCE_ROOT: GraphitSource
const page = join(__dirname, 'index.html')
const profile = app.commandLine.getSwitchValue('user-data-dir') || join(app.getPath('appData'), 'graphit-prototype')
mkdirSync(profile, { recursive: true })
app.setPath('userData', resolve(profile))
const userData = app.getPath('userData')

protocol.registerSchemesAsPrivileged([{
  scheme: previewScheme,
  privileges: { standard: true, secure: true, corsEnabled: true, supportFetchAPI: true },
}])

function createWindow(previews: BrowserPreviews) {
  const win = new BrowserWindow({
    title: 'Graphit',
    width: 1440,
    height: 920,
    minWidth: 740,
    minHeight: 480,
    icon: join(__dirname, 'icon.png'),
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    },
  })
  const view = win.webContents
  view.setWindowOpenHandler(() => ({ action: 'deny' }))
  view.on('will-navigate', (event) => event.preventDefault())
  view.on('will-frame-navigate', event => {
    if (event.isMainFrame || !previews.isDocument(event.url)) event.preventDefault()
  })
  view.on('did-frame-finish-load', (_event, main, processId, routingId) => {
    if (main) return
    const frame = webFrameMain.fromId(processId, routingId)
    if (!frame || frame.parent !== view.mainFrame || !previews.canInspect(frame.origin)) return
    // Run only the fixed, unprivileged inspector in the preview's own world.
    // Closing the dialog can destroy its frame before the evaluation completes.
    void frame.executeJavaScript(`void (${installPreviewInspection.toString()})()`).catch(() => {})
  })
  view.on('did-navigate', () => previews.clear())
  view.once('destroyed', () => previews.clear())
  view.session.setPermissionRequestHandler((_webContents, _permission, respond) => respond(false))
  view.session.setPermissionCheckHandler(() => false)
  win.once('ready-to-show', () => {
    win.show()
    // Windows can apply an older launcher's hidden startup flag to the first show.
    if (process.platform === 'win32' && !win.isVisible()) win.show()
  })
  return win
}

// One owner per locked profile. Windows subscribe to it and never start or
// recover workers just by connecting.
function startDesktop() {
  const desktop = session.defaultSession
  const previews = new BrowserPreviews(origin => {
    void desktop.clearStorageData({ origin }).catch(error => console.error(error))
  })
  desktop.protocol.handle(previewScheme, request => previews.respond(request))
  desktop.webRequest.onBeforeRequest((request, done) => done({ cancel: !previews.allows(request) }))
  let window: BrowserWindow | undefined
  let quitting = false
  type Delivery = [channel: string, ...args: unknown[]]
  let connection: { frame: Electron.WebFrameMain; queue?: Delivery[] } | undefined
  let choosing = false
  const unsaved = new Set<string>()
  let setup: 'awaiting-reply' | 'started' | undefined
  const currentVersion = app.getVersion()
  // Distinct profile locks must not share downloaded executables or cleanup.
  const local = process.env.LOCALAPPDATA && /^[a-z]:[\\/]/i.test(process.env.LOCALAPPDATA)
    ? process.env.LOCALAPPDATA : join(app.getPath('home'), 'AppData', 'Local')
  const cacheDir = join(local, 'Graphit', 'Updates', createHash('sha256').update(userData.toLowerCase()).digest('hex'))
  const application = createApplication({
    userData, sourceRoot: GRAPHIT_SOURCE_ROOT, safeStorage, previews,
    openWeb: href => shell.openExternal(href), onIdle: quitIfIdle,
    updates: process.platform === 'win32' ? {
      currentVersion, ...createGitHubUpdates({ currentVersion, cacheDir }),
      async confirm(version, external) {
        const win = updateWindow()
        const { response } = await dialog.showMessageBox(win, {
          type: 'question', title: 'Graphit', message: 'Update Graphit to ' + version + '?',
          detail: (external ? 'An external MCP client requested this update. ' : '') +
            'Graphit will download and verify the update from GitHub, then close and open Graphit Setup.',
          buttons: ['Cancel', 'Download and update'], defaultId: 0, cancelId: 0, noLink: true,
        })
        return response === 1 && win === updateWindow()
      },
      async launch(installer, version, external) {
        const win = updateWindow()
        if (installer !== join(cacheDir, 'Graphit-Setup-' + version + '.exe')) {
          throw new Error('Invalid Graphit installer.')
        }
        win.setEnabled(false)
        try {
          const child = spawn(installer, [], { cwd: cacheDir, detached: true, stdio: 'ignore', shell: false })
          await once(child, 'spawn')
          child.unref()
          setup = external ? 'started' : 'awaiting-reply'
        } catch {
          if (!win.isDestroyed()) win.setEnabled(true)
          throw new ExternalTargetError('Could not open Graphit Setup. Check your Windows permissions and try again.')
        }
      },
    } : undefined,
  })
  const commands = application.desktop
  commands.subscribe(send)
  void application.startMcpServer()

  function quitIfIdle() {
    if (!quitting && (!window || setup === 'started') && application.isIdle()) app.quit()
  }
  function currentWindow() {
    if (quitting || !window || window.isDestroyed()) throw new Error('Unknown Graphit window.')
    return window
  }
  function updateWindow() {
    const win = currentWindow()
    if (choosing || !connection || connection.queue || connection.frame !== win.webContents.mainFrame ||
        connection.frame.url !== pathToFileURL(page).href || win.webContents.isCrashed()) {
      throw new ExternalTargetError('Open Graphit and finish any open dialogs before updating.')
    }
    if (unsaved.size) throw new ExternalTargetError('Resolve unsaved canvas changes before updating.')
    return win
  }
  function send(...delivery: Delivery) {
    if (!connection) return
    const { frame, queue } = connection
    if (queue) {
      queue.push(delivery)
      return
    }
    // A renderer can disappear during delivery. Its lifetime must never
    // determine whether a worker succeeds or records its next checkpoint.
    try {
      if (!frame.isDestroyed() && !frame.detached) frame.send(...delivery)
    } catch (error) {
      connection = undefined
      console.error(error)
    }
  }
  function handle<Args extends unknown[]>(channel: string, operation: (...args: Args) => unknown) {
    ipcMain.handle(channel, async (event, ...args: Args) => {
      const view = currentWindow().webContents
      if (event.sender !== view || view.isDestroyed() || view.isCrashed() ||
          event.senderFrame !== view.mainFrame || event.senderFrame.url !== pathToFileURL(page).href) {
        throw new Error('Unknown Graphit window.')
      }
      try {
        return { value: await operation(...args) }
      } catch (error) {
        return { error: errorMessage(error) }
      }
    })
  }

  handle('connect', () => {
    // Capture the session synchronously and buffer subsequent events until
    // this renderer has installed its listeners.
    const frame = currentWindow().webContents.mainFrame
    if (connection?.frame === frame) return commands.snapshot()
    const snapshot = application.attachDesktop()
    unsaved.clear()
    connection = { frame, queue: [] }
    return snapshot
  })
  handle('connected', () => {
    if (!connection?.queue || connection.frame !== currentWindow().webContents.mainFrame) return
    const { queue } = connection
    connection.queue = undefined
    for (const delivery of queue) send(...delivery)
  })
  handle('copy-text', (text: unknown) => {
    if (typeof text !== 'string') throw new Error('Invalid clipboard text.')
    clipboard.writeText(text)
  })
  handle('choose-workspace', async (recoverProjectId?: string) => {
    if (choosing) throw new Error('The workspace picker is already open.')
    choosing = true
    try {
      const win = currentWindow()
      const frame = win.webContents.mainFrame
      const origin = connection
      const result = await dialog.showOpenDialog(win, {
        title: recoverProjectId ? 'Choose folder' : 'New Project',
        defaultPath: application.workspaceFolder(),
        properties: ['openDirectory'],
      })
      if (result.canceled || !result.filePaths.length) return null
      if (win !== currentWindow() || win.webContents.mainFrame !== frame || origin !== connection) {
        throw new Error('Unknown Graphit window.')
      }
      return await commands.openProject(result.filePaths[0], recoverProjectId)
    } finally {
      choosing = false
    }
  })
  // Invoke replies can overtake webContents.send. Mark the end of the turn on
  // the same ordered event stream as its activity, steering and usage.
  handle('send-chat', async (turnId: string, ...args: Parameters<typeof commands.sendChat>) => {
    const origin = connection
    try {
      return await commands.sendChat(...args)
    } finally {
      if (connection === origin) send('chat-finished-' + turnId)
    }
  })

  handle('load', commands.load)
  handle('new-canvas', commands.newCanvas)
  handle('set-model-preference', commands.setModelPreference)
  handle('set-chat-model-settings', commands.setChatModelSettings)
  handle('project-rules', commands.projectRules)
  handle('list-pins', commands.listPins)
  handle('pin-result', commands.pinResult)
  handle('change-pin', commands.changePin)
  handle('save-result-notes', commands.saveResultNotes)
  handle('propose-follow-up', commands.proposeFollowUp)
  handle('open-result-source', commands.openResultSource)
  handle('open-result-preview', commands.openResultPreview)
  handle('open-browser-preview', commands.openBrowserPreview)
  handle('close-browser-preview', commands.closeBrowserPreview)
  handle('review-canvas', commands.reviewCanvas)
  handle('set-tabs', commands.setTabs)
  handle('set-canvas-completed', commands.setCanvasCompleted)
  handle('set-auto-complete-days', commands.setAutoCompleteDays)
  handle('interact', commands.interact)
  // A failed canvas save leaves the draft in the renderer. Keep that window
  // alive until the user has saved the draft or closed the window themselves.
  async function saveCanvas(id: string, write: Promise<void>) {
    const origin = connection
    unsaved.add(id)
    await write
    if (connection === origin) unsaved.delete(id)
  }
  handle('set-canvas-groups', (...args: Parameters<typeof commands.setCanvasGroups>) =>
    saveCanvas(args[0], commands.setCanvasGroups(...args)))
  handle('save', (...args: Parameters<typeof commands.save>) => saveCanvas(args[1], commands.save(...args)))
  handle('answer-prompt', commands.answerPrompt)
  handle('steer', commands.steer)
  handle('run', commands.run)
  handle('stop', commands.stop)
  handle('list-providers', commands.listProviders)
  handle('save-provider', commands.saveProvider)
  handle('delete-provider', commands.deleteProvider)
  handle('mcp-server-status', commands.mcpServerStatus)
  handle('create-mcp-key', commands.createMcpKey)
  handle('revoke-mcp-key', commands.revokeMcpKey)
  handle('get-update-status', commands.getUpdateStatus)
  handle('check-for-updates', commands.checkForUpdates)
  handle('install-update', commands.installUpdate)
  handle('update-acknowledged', () => {
    if (setup !== 'awaiting-reply') return
    setup = 'started'
    setImmediate(quitIfIdle)
  })
  handle('codex-status', commands.codexStatus)
  handle('list-models', commands.listModels)
  handle('compare-experiments', commands.compareExperiments)
  handle('adopt-experiments', commands.adoptExperiments)
  handle('open-chat', commands.openChat)
  handle('git-changes', commands.gitChanges)
  handle('git-file', commands.gitFile)
  handle('git-review', commands.gitReview)
  handle('git-stage', commands.gitStage)
  handle('git-commit-preview', commands.gitCommitPreview)
  handle('git-commit', commands.gitCommit)
  handle('branch-bases', commands.branchBases)
  handle('branch-result', commands.branchResult)
  handle('close-chat', commands.closeChat)
  handle('save-chat-result-notes', commands.saveChatResultNotes)

  function openCanvas() {
    if (quitting || setup) return
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore()
      if (!window.isVisible()) window.show()
      window.focus()
      return
    }
    const win = createWindow(previews)
    window = win
    const view = win.webContents
    function disconnect() {
      if (window !== win || !connection) return
      if (!connection.queue) application.detachDesktop()
      connection = undefined
    }
    // A full main-frame navigation can reuse the same WebContents.
    view.on('did-navigate', () => {
      if (window === win) connection = undefined
    })
    view.once('render-process-gone', () => {
      disconnect()
      if (!win.isDestroyed()) win.destroy()
    })
    view.once('destroyed', disconnect)
    win.once('closed', () => {
      disconnect()
      if (window === win) window = undefined
    })
    void win.loadFile(page).catch(error => {
      if (!win.isDestroyed()) console.error(error)
    })
  }

  app.on('second-instance', openCanvas)
  app.on('activate', openCanvas)
  app.on('window-all-closed', quitIfIdle)
  app.once('before-quit', () => {
    quitting = true
    connection = undefined
    application.shutdown()
  })
  Menu.setApplicationMenu(null)
  openCanvas()
}

if (app.requestSingleInstanceLock()) void app.whenReady().then(startDesktop)
else app.quit()
