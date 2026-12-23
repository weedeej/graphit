import { app, BrowserWindow, dialog, ipcMain, Menu } from 'electron'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { createResponder, type CodexAnswer } from './codex-request'
import { checkGraph } from './graph-store'
import { LibraryStore } from './library'
import { runGraph } from './runner'
import type { Activity, Progress, PromptRequest, RunMode } from './shared'

// Keep the previous workspace for profiles that have never chosen a folder.
declare const GRAPHIT_SOURCE_ROOT: string
const page = join(__dirname, 'index.html')
const profile = app.commandLine.getSwitchValue('user-data-dir') || join(app.getPath('appData'), 'graphit-prototype')
mkdirSync(profile, { recursive: true })
app.setPath('userData', resolve(profile))
const userData = app.getPath('userData')

function runMode(mode: unknown): RunMode {
  if (mode === 'run' || mode === 'resume') return mode
  if (mode && typeof mode === 'object' && 'retry' in mode && typeof mode.retry === 'string') {
    return { retry: mode.retry }
  }
  throw new Error('Unknown run mode.')
}

function openCanvas() {
  Menu.setApplicationMenu(null)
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
  view.on('will-frame-navigate', (event) => event.preventDefault())
  view.session.setPermissionRequestHandler((_webContents, _permission, respond) => respond(false))
  view.session.setPermissionCheckHandler(() => false)
  app.on('second-instance', () => {
    if (win.isMinimized()) win.restore()
    win.focus()
  })

  let store: LibraryStore
  let choosing = false
  const runs = new Map<string, AbortController>()
  function send(channel: string, ...args: unknown[]) {
    if (!view.isDestroyed() && !view.isCrashed()) view.send(channel, ...args)
  }
  function handle(channel: string, operation: (...args: unknown[]) => unknown) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (event.sender !== view || event.senderFrame !== view.mainFrame || event.senderFrame.url !== pathToFileURL(page).href) {
        throw new Error('Unknown Graphit window.')
      }
      try {
        return { value: await operation(...args) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
  }
  handle('load', () => {
    store ??= new LibraryStore(userData, GRAPHIT_SOURCE_ROOT)
    return store.data
  })
  handle('choose-workspace', async () => {
    if (choosing) throw new Error('The workspace picker is already open.')
    choosing = true
    try {
      const active = store.data.activeId
      const result = await dialog.showOpenDialog(win, {
        title: 'New Project',
        defaultPath: active ? store.project(store.canvas(active).projectId).folder : undefined,
        properties: ['openDirectory'],
      })
      if (result.canceled || !result.filePaths.length) return null
      return store.openProject(result.filePaths[0])
    } finally {
      choosing = false
    }
  })
  handle('new-canvas', projectId => store.newCanvas(projectId))
  handle('set-tabs', (tabs, activeId) => store.setTabs(tabs, activeId))
  handle('save', (graph, id) => {
    checkGraph(graph)
    const canvas = store.canvas(id)
    if (runs.has(canvas.id) && !isDeepStrictEqual(canvas.graph, graph)) {
      throw new Error('Wait for this canvas to finish running before editing it.')
    }
    store.edit(canvas.id, graph)
  })
  // Only the visible request can be answered. Never reuse its ID across nodes or runs.
  let nextId = 0
  const waiting: { request: PromptRequest; finish: (answer: CodexAnswer | null) => void }[] = []
  function displayPrompt() {
    send('prompt', waiting[0]?.request ?? null)
  }
  handle('answer-prompt', (id, answer) => {
    const current = waiting[0]
    if (!current || current.request.id !== id) return
    if (answer !== null && (
      typeof answer !== 'object' || !('action' in answer) || !('values' in answer) ||
      !current.request.prompt.actions.some(action => action.id === answer.action) ||
      !answer.values || typeof answer.values !== 'object' || Array.isArray(answer.values) ||
      !Object.values(answer.values).every(value => typeof value === 'string')
    )) throw new Error('Invalid Codex response.')
    current.finish(answer as CodexAnswer | null)
  })
  handle('run', async (graph, id, requestedMode) => {
    const canvasId = store.canvas(id).id
    if (runs.has(canvasId)) throw new Error('This canvas is already running.')
    const mode = runMode(requestedMode)
    checkGraph(graph)
    // Bind the run to the saved project, never to whichever tab is currently visible.
    const folder = store.workspace(canvasId)
    store.edit(canvasId, graph)
    const progress = store.begin(canvasId, mode)
    const controller = new AbortController()
    runs.set(canvasId, controller)
    const emit = (event: Progress) => {
      const changedGraph = store.checkpoint(canvasId, event)
      send('progress', event, canvasId, changedGraph)
    }
    const onActivity = (event: Activity) => {
      store.activity(canvasId, event)
      send('activity', event, canvasId)
    }
    const respond = createResponder((prompt, signal) => new Promise(resolve => {
      const ended = AbortSignal.any([signal, controller.signal])
      if (ended.aborted) return resolve(null)
      const request = { id: ++nextId, canvasId, prompt }
      const cancel = () => finish(null)
      function finish(answer: CodexAnswer | null) {
        ended.removeEventListener('abort', cancel)
        const index = waiting.findIndex(entry => entry.request === request)
        if (index < 0) return
        waiting.splice(index, 1)
        if (index === 0) displayPrompt()
        resolve(answer)
      }
      ended.addEventListener('abort', cancel)
      waiting.push({ request, finish })
      if (waiting.length === 1) displayPrompt()
    }))
    try {
      await runGraph(graph, folder, emit, controller.signal, respond, { mode, progress, onActivity })
    } finally {
      controller.abort()
      runs.delete(canvasId)
      store.interrupt(canvasId)
    }
  })
  handle('stop', id => runs.get(store.canvas(id).id)?.abort())
  function stopAll() {
    for (const [id, run] of runs) {
      run.abort()
      // Closing the last window may terminate Electron before the run promise settles.
      // If a disk write fails, the next launch converts the last running checkpoint to stopped.
      try { store.interrupt(id) } catch (error) { console.error(error) }
    }
  }
  win.on('close', stopAll)
  view.on('render-process-gone', stopAll)
  win.once('ready-to-show', () => win.show())
  void win.loadFile(page)
}

if (!app.requestSingleInstanceLock()) app.quit()
else void app.whenReady().then(openCanvas)
