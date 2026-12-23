import { app, BrowserWindow, ipcMain, Menu } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runGraph } from './runner'
import type { Graph, Progress } from './shared'

// The local build links back to its source checkout, even when launched from release/.
declare const GRAPHIT_SOURCE_ROOT: string
const workspace = GRAPHIT_SOURCE_ROOT
const page = join(__dirname, 'index.html')
const profile = app.commandLine.getSwitchValue('user-data-dir') || join(app.getPath('appData'), 'graphit-prototype')
mkdirSync(profile, { recursive: true })
app.setPath('userData', resolve(profile))
const graphPath = join(app.getPath('userData'), 'graph.json')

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
  handle('save', (graph) => {
    checkGraph(graph)
    const temp = graphPath + '.tmp'
    writeFileSync(temp, JSON.stringify(graph))
    renameSync(temp, graphPath)
  })
  handle('run', async (graph, access) => {
    if (run) throw new Error('A graph is already running.')
    checkGraph(graph)
    if (access !== 'read-only' && access !== 'workspace-write') throw new Error('Unknown access mode.')
    if (!statSync(join(workspace, 'src', 'main.ts'), { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Graphit prototype source is missing at ' + workspace)
    }
    const emit = (event: Progress) => {
      if (!view.isDestroyed()) view.send('progress', event)
    }
    run = new AbortController()
    try {
      await runGraph(graph, workspace, access, emit, run.signal)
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
