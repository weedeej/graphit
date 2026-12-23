import { app, BrowserWindow, dialog, ipcMain, Menu } from 'electron'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runGraph } from './runner'
import type { Graph, Progress } from './shared'

// Keep the previous workspace for profiles that have never chosen a folder.
declare const GRAPHIT_SOURCE_ROOT: string
const page = join(__dirname, 'index.html')
const profile = app.commandLine.getSwitchValue('user-data-dir') || join(app.getPath('appData'), 'graphit-prototype')
mkdirSync(profile, { recursive: true })
app.setPath('userData', resolve(profile))
const graphPath = join(app.getPath('userData'), 'graph.json')
const workspacePath = join(app.getPath('userData'), 'workspace.json')

function saveJson(path: string, value: unknown) {
  const temp = path + '.tmp'
  writeFileSync(temp, JSON.stringify(value))
  renameSync(temp, path)
}

function loadWorkspace(): string {
  try {
    const { workspace } = JSON.parse(readFileSync(workspacePath, 'utf8'))
    if (typeof workspace === 'string' && isAbsolute(workspace)) return workspace
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return GRAPHIT_SOURCE_ROOT
  }
  // Leave the picker usable without silently directing work into a different folder.
  return ''
}

function workspaceDirectory(path: string): string {
  if (!path) throw new Error('Choose a workspace folder before running.')
  try {
    const folder = realpathSync.native(path)
    if (statSync(folder).isDirectory()) return folder
  } catch {
    // Missing or inaccessible folders can be replaced from the top bar.
  }
  throw new Error('Workspace folder unavailable. Choose another folder. ' + path)
}

function checkGraph(graph: unknown): asserts graph is Graph {
  const value = graph as Partial<Graph> | null
  if (
    typeof value?.title !== 'string' ||
    !Array.isArray(value.nodes) ||
    !Array.isArray(value.edges) ||
    !value.nodes.every((node) =>
      typeof node?.id === 'string' && typeof node.title === 'string' &&
      typeof node.instruction === 'string' && Number.isFinite(node.x) && Number.isFinite(node.y)
    ) ||
    !value.edges.every((edge) => typeof edge?.source === 'string' && typeof edge.target === 'string')
  ) throw new Error('Invalid Graphit graph.')
}

function loadGraph(): Graph | null {
  if (!existsSync(graphPath)) return null
  try {
    const graph: unknown = JSON.parse(readFileSync(graphPath, 'utf8'))
    checkGraph(graph)
    return graph
  } catch {
    throw new Error('Could not open the saved graph at ' + graphPath)
  }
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

  let workspace = loadWorkspace()
  let choosing = false
  let run: AbortController | undefined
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
  handle('load', () => ({ workspace, graph: loadGraph() }))
  handle('choose-workspace', async () => {
    if (run) throw new Error('Wait for the run to finish before changing folders.')
    if (choosing) throw new Error('The workspace picker is already open.')
    choosing = true
    try {
      const result = await dialog.showOpenDialog(win, {
        title: 'Choose workspace folder',
        defaultPath: workspace || undefined,
        properties: ['openDirectory'],
      })
      if (result.canceled || !result.filePaths.length) return null
      const folder = workspaceDirectory(result.filePaths[0])
      saveJson(workspacePath, { workspace: folder })
      workspace = folder
      return workspace
    } finally {
      choosing = false
    }
  })
  handle('save', (graph) => {
    checkGraph(graph)
    saveJson(graphPath, graph)
  })
  handle('run', async (graph, access) => {
    if (run) throw new Error('A graph is already running.')
    if (choosing) throw new Error('Finish choosing the workspace before running.')
    checkGraph(graph)
    if (access !== 'read-only' && access !== 'workspace-write') throw new Error('Unknown access mode.')
    const folder = workspaceDirectory(workspace)
    if (relative(workspace, folder)) {
      throw new Error('The workspace path has changed. Choose the folder again.')
    }
    const emit = (event: Progress) => {
      if (!view.isDestroyed()) view.send('progress', event)
    }
    run = new AbortController()
    try {
      await runGraph(graph, folder, access, emit, run.signal)
    } finally {
      run = undefined
    }
  })
  handle('stop', () => run?.abort())
  win.on('close', () => run?.abort())
  view.on('render-process-gone', () => run?.abort())
  win.once('ready-to-show', () => win.show())
  void win.loadFile(page)
}

if (!app.requestSingleInstanceLock()) app.quit()
else void app.whenReady().then(openCanvas)
