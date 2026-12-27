import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, safeStorage, session, webFrameMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { applyChatProgress, chatInstruction, type DesktopSession, type LiveChat } from './background'
import { BrowserPreviews, previewScheme } from './browser-preview'
import { chatInput, chatPrompt, stepReferences, validRanges, type Draft } from './canvas-mentions'
import { codexStatus, createChat, listModels, type Live } from './codex'
import { adoptExperiments, compareExperiments } from './comparison'
import { steerActivity } from './codex-activity'
import type { CodexResponder } from './codex-request'
import { desktopBuilds } from './desktop-builds'
import { completedEdits, nodeResultEdits, resultBranch } from './experiment'
import { gitChanges, gitFile } from './git-changes'
import { gitCommit, gitCommitPreview, validCommitAction, validCommitRequest } from './git-commit'
import { gitReview, type GitReviewState } from './git-review'
import { gitStage } from './git-stage'
import { gitReviewKey, type GitReviewAction, type GitReviewFile, type GitStageAction } from './git-types'
import { resultRevisions } from './git-worktree'
import { checkGraph, validModelSettings } from './graph-store'
import { minute } from './interaction-time'
import { LibraryStore } from './library'
import { LiveCanvases } from './live-canvases'
import { supportedModelSettings } from './model-preferences'
import { activeMentions, linkedReferences, validContext } from './node-context'
import { pinChoices, pinResult } from './pin-sources'
import { installPreviewInspection } from './preview-inspection'
import { pinsFor } from './project-pins'
import { projectRules } from './project-rules'
import { PromptRegistry } from './prompt-registry'
import { boundProvider, ProviderStore } from './providers'
import { validResultNotes } from './result-evidence'
import { openResultSource } from './result-source'
import type { RunState } from './run-state'
import { runGraph, runTask } from './runner'
import { isManagedProvider, type Activity, type ChatProgress, type Mention, type ModelSettings, type Progress, type RunMode,
  type PromptRequest, type ResultOrigin, type SteerTarget, type UsageAttempt } from './shared'

// Keep the previous workspace for profiles that have never chosen a folder.
declare const GRAPHIT_SOURCE_ROOT: string
const page = join(__dirname, 'index.html')
const profile = app.commandLine.getSwitchValue('user-data-dir') || join(app.getPath('appData'), 'graphit-prototype')
mkdirSync(profile, { recursive: true })
app.setPath('userData', resolve(profile))
const userData = app.getPath('userData')

protocol.registerSchemesAsPrivileged([{
  scheme: previewScheme,
  privileges: { standard: true, secure: true, corsEnabled: true, supportFetchAPI: true },
}])

function runMode(mode: unknown): RunMode {
  if (mode === 'run' || mode === 'resume') return mode
  if (mode && typeof mode === 'object' && 'retry' in mode && typeof mode.retry === 'string') {
    return { retry: mode.retry }
  }
  throw new Error('Unknown run mode.')
}

function checkChatId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid chat ID.')
}

function checkProjectId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !id.trim()) throw new Error('Unknown project.')
}

function validReviewFile(value: unknown): value is GitReviewFile {
  const file = value as Partial<GitReviewFile> | null
  return typeof file?.root === 'string' && isAbsolute(file.root) && !file.root.includes('\0') &&
    typeof file.path === 'string' && !!file.path && !file.path.includes('\0') &&
    (file.branch === null || typeof file.branch === 'string') && (file.head === null || typeof file.head === 'string') &&
    (file.group === 'unstaged' || file.group === 'staged' || file.group === 'untracked' || file.group === 'conflicted')
}

function validReviewAction(value: unknown): value is GitReviewAction | undefined {
  if (value === undefined) return true
  const action = value as GitReviewAction | null
  if (typeof action?.revision !== 'string' || !action.revision) return false
  if (action.kind === 'comment') return Number.isSafeInteger(action.line) && action.line >= 0 &&
    typeof action.text === 'string' && !!action.text.trim()
  return (action.kind === 'accept' || action.kind === 'reject') && Array.isArray(action.ids) && action.ids.length > 0 &&
    new Set(action.ids).size === action.ids.length && [...action.ids].every(id => typeof id === 'string' && !!id)
}

function validStageAction(value: unknown): value is GitStageAction {
  const action = value as GitStageAction | null
  return (action?.kind === 'stage' || action?.kind === 'unstage') &&
    typeof action.revision === 'string' && !!action.revision.trim() && !action.revision.includes('\0') &&
    (action.hunk === undefined || (Number.isSafeInteger(action.hunk) && action.hunk >= 0)) &&
    Object.keys(action).every(key => key === 'kind' || key === 'revision' || key === 'hunk')
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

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
  let store: LibraryStore
  const providers = new ProviderStore(userData, safeStorage)
  const live = new LiveCanvases(() => store.data.canvases, logSteer, async (projectId, input) => {
    const canvas = await store.proposeCanvasWithSelection(projectId, input)
    send('canvas-proposed', canvas)
    return canvas
  })
  let choosing = false
  type ActiveRun = { controller: AbortController; dispatchId: string; stopping: boolean }
  const runs = new Map<string, ActiveRun>()
  function currentWindow() {
    if (quitting || !window || window.isDestroyed()) throw new Error('Unknown Graphit window.')
    return window
  }
  function send(...delivery: Delivery) {
    if (!connection) return
    const { frame, queue } = connection
    if (queue) {
      queue.push(structuredClone(delivery))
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
  function handle(channel: string, operation: (...args: unknown[]) => unknown) {
    ipcMain.handle(channel, async (event, ...args) => {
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
  function completeInactiveCanvases() {
    const ids = store.completeInactiveCanvases()
    if (ids.length) send('canvas-completion', ids, true)
  }
  function modelCatalog(folder: string, provider?: string, sourceFolder?: string) {
    // Managed IDs resolve to one profile-wide provider. Codex routes can vary by folder.
    return provider && isManagedProvider(provider) ? providers.listModels(provider) : listModels(folder, provider, sourceFolder)
  }
  async function canvasModelAvailable(source: string, destination: string, settings: ModelSettings) {
    const catalog = await modelCatalog(destination, settings.provider, source)
    if (!catalog.models.some(item => item.model === (settings.model ?? catalog.defaults.model))) return false
    const supported = supportedModelSettings(settings, catalog)
    return (!settings.effort || settings.effort === supported.effort) &&
      (!settings.serviceTier || settings.serviceTier === supported.serviceTier) &&
      (!settings.cyberAccessProgram || settings.cyberAccessProgram === supported.cyberAccessProgram)
  }
  function library() {
    if (!store) {
      store = new LibraryStore(userData, GRAPHIT_SOURCE_ROOT, canvasModelAvailable)
      setInterval(completeInactiveCanvases, minute).unref()
    }
    return store
  }
  function load() {
    library()
    completeInactiveCanvases()
    return store.data
  }
  handle('load', load)
  handle('connect', (): DesktopSession => {
    // Capture the entire session synchronously. Buffer subsequent changes
    // until this renderer has installed its event listeners.
    closeAfterBranch.clear()
    const snapshot = structuredClone({
      ...load(),
      live: {
        runs: Array.from(runs, ([canvasId, { dispatchId, stopping }]) => ({ canvasId, dispatchId, stopping })),
        prompts: pendingPrompts,
        steers: Array.from(steers, ([steerId, { target }]) => ({ steerId, target })),
        chats: Array.from(chats.values(), ({ transcript }) => transcript),
      },
    })
    const frame = currentWindow().webContents.mainFrame
    if (connection?.frame !== frame) connection = { frame, queue: [] }
    return snapshot
  })
  handle('connected', () => {
    if (!connection?.queue || connection.frame !== currentWindow().webContents.mainFrame) return
    const { queue } = connection
    connection.queue = undefined
    for (const delivery of queue) send(...delivery)
  })
  handle('choose-workspace', async () => {
    if (choosing) throw new Error('The workspace picker is already open.')
    choosing = true
    try {
      const active = store.data.activeId
      const result = await dialog.showOpenDialog(currentWindow(), {
        title: 'New Project',
        defaultPath: active ? store.project(store.canvas(active).projectId).folder : undefined,
        properties: ['openDirectory'],
      })
      if (result.canceled || !result.filePaths.length) return null
      return await store.openProjectWithSelection(result.filePaths[0])
    } finally {
      choosing = false
    }
  })
  handle('new-canvas', (projectId, settings) => {
    if (!validModelSettings(settings)) throw new Error('Invalid model settings.')
    return store.newCanvasForProject(projectId, settings)
  })
  handle('set-model-preference', (projectId, scope, settings) => store.setModelPreference(projectId, scope, settings))
  handle('project-rules', projectId => {
    checkProjectId(projectId)
    return projectRules(store.projectFolder(projectId), GRAPHIT_SOURCE_ROOT)
  })
  handle('list-pins', projectId => store.project(projectId).pins?.filter(pin => !pin.retired) ?? [])
  handle('pin-result', (projectId, origin, output, draft) => pinResult(store, projectId, origin, output, draft))
  handle('change-pin', (projectId, id, revision, draft) => {
    store.changePin(projectId, id, revision, draft)
  })
  handle('save-result-notes', (id, nodeId, output, notes, attemptId) =>
    store.saveResultNotes(id, nodeId, output, notes, attemptId))
  handle('propose-follow-up', async (projectId, instruction, evidence) => {
    checkProjectId(projectId)
    send('canvas-proposed', await store.proposeFollowUpWithSelection(projectId, instruction, evidence))
  })
  handle('open-result-source', (projectId, target) => {
    checkProjectId(projectId)
    return openResultSource(store.projectFolder(projectId), target)
  })
  handle('open-result-preview', (projectId, target) => {
    checkProjectId(projectId)
    return previews.open(store.projectFolder(projectId), target, { mode: 'thumbnail' })
  })
  handle('open-browser-preview', (projectId, source, html) => {
    checkProjectId(projectId)
    return previews.open(store.projectFolder(projectId), source, { html })
  })
  handle('close-browser-preview', url => previews.close(url))
  handle('review-canvas', (id, decision, nodeId) => {
    const canvas = store.canvas(id)
    if (runs.has(canvas.id)) throw new Error('Wait for this canvas to finish running before editing it.')
    return store.reviewCanvas(canvas.id, decision, nodeId)
  })
  handle('set-tabs', (tabs, activeId) => store.setTabs(tabs, activeId))
  handle('set-canvas-completed', (id, completed) => {
    const canvas = store.setCanvasCompleted(id, completed)
    if (canvas) send('canvas-completion', [canvas.id], completed, completed ? undefined : canvas.lastInteractedAt)
  })
  handle('set-auto-complete-days', days => {
    store.setAutoCompleteDays(days)
    completeInactiveCanvases()
  })
  handle('interact', id => store.interact(id))
  handle('set-canvas-groups', (id, groups) => store.setCanvasGroups(id, groups))
  handle('save', (graph, id, groups) => {
    checkGraph(graph)
    const canvas = store.canvas(id)
    if (runs.has(canvas.id) && !isDeepStrictEqual(canvas.graph, graph)) {
      throw new Error('Wait for this canvas to finish running before editing it.')
    }
    store.edit(canvas.id, graph, groups)
  })
  let pendingPrompts: PromptRequest[] = []
  const prompts = new PromptRegistry(requests => {
    pendingPrompts = requests
    send('prompt', requests)
  }, (request, entries) => pinChoices(store, request, entries))
  handle('answer-prompt', (id, attemptId, answer, pins) => {
    const target = prompts.answer(id, attemptId, answer, pins)
    if (!target) return
    const event = { id: randomUUID(), kind: 'prompt-reply' as const, text: '' }
    if ('chatId' in target) chatProgress(target.chatId, event)
    else recordActivity(target.canvasId, { ...event, nodeId: target.nodeId })
  })
  function recordActivity(canvasId: string, event: Activity, dispatchId = runs.get(canvasId)?.dispatchId) {
    if (!dispatchId || !store.isActive(canvasId, dispatchId)) return
    const item = store.activity(canvasId, event, dispatchId)
    send('activity', item, canvasId)
  }
  function logSteer(target: SteerTarget, text: string, sender?: string) {
    const event = steerActivity(text, sender)
    if ('chatId' in target) chatProgress(target.chatId, event)
    else recordActivity(target.canvasId, { ...event, nodeId: target.nodeId })
  }
  const steers = new Map<string, { target: SteerTarget; deliver: (draft: Draft) => Promise<void> }>()
  function liveTurn(projectId: string, target: SteerTarget, mentions: Mention[]) {
    const source = 'canvasId' in target ? target : undefined
    const turn: Live = {
      call: live.forMentions(projectId, mentions, source),
      projectPins: () => pinsFor(store.project(projectId), source?.canvasId, source?.nodeId),
      onSteer(steer) {
        const unregister = source && live.register(source.canvasId, source.nodeId, steer)
        const steerId = randomUUID()
        const deliver = async (draft: Draft) => {
          await steer(chatPrompt(draft, store.data.canvases, projectId))
          if (!steers.has(steerId)) return
          logSteer(target, draft.text)
          turn.developerSteering ??= []
          turn.developerSteering.push(draft.text.trim())
          // Only confirmed user messages can extend this turn's canvas access.
          if (draft.mentions.length) {
            mentions = mentions.concat(draft.mentions)
            turn.call = live.forMentions(projectId, mentions, source)
          }
        }
        steers.set(steerId, { target, deliver })
        send('steer-ready', target, steerId)
        return () => {
          steers.delete(steerId)
          unregister?.()
          // The node can still be saving its result after its worker stops accepting guidance.
          send('steer-ready', target, '')
        }
      },
    }
    return turn
  }
  handle('steer', (steerId, message, mentions) => {
    const steer = typeof steerId === 'string' && steers.get(steerId)
    if (!steer) throw new Error('This turn is no longer running.')
    // A question can arrive before the renderer replaces this turn's composer.
    const { target } = steer
    if (pendingPrompts.some(request => 'chatId' in target ? request.chatId === target.chatId
      : request.canvasId === target.canvasId && request.nodeId === target.nodeId)) {
      throw new Error('Resolve the pending request before steering this turn.')
    }
    if (typeof message !== 'string' || !message.trim()) throw new Error('Enter a message.')
    if (!validRanges(message, mentions)) throw new Error('Invalid message mentions.')
    return steer.deliver({ text: message, mentions: mentions ?? [] })
  })
  function taskCheckout(projectId: string, folder: string, edits: (nodeId: string) => string[]) {
    const isolated = !!store.project(projectId).experiment
    return {
      verifyExperiment: isolated ? () => { store.projectFolder(projectId) } : undefined,
      resultRevisions: (nodeId: string) => resultRevisions(folder, isolated ? [] : edits(nodeId)),
    }
  }
  function sendBuildDecisions(run?: RunState, first = false) {
    if (!run || (!first && !run.buildDecisions)) return
    const { canvasId, dispatchId, status, buildDecisions } = run
    send('build-decisions', first ? run : { canvasId, dispatchId, status, buildDecisions })
  }
  handle('run', async (graph, id, requestedMode) => {
    const canvas = store.canvas(id)
    const { id: canvasId, projectId } = canvas
    if (runs.has(canvasId)) throw new Error('This canvas is already running.')
    const mode = runMode(requestedMode)
    checkGraph(graph)
    // Bind the run to the saved project, never to whichever tab is currently visible.
    store.edit(canvasId, graph)
    const { plan } = store.dispatch(canvasId, mode)
    const owner = connection
    const { dispatchId, folder, graph: runGraphSnapshot, agentNodeSettings } = canvas.run!
    const controller = new AbortController()
    const run: ActiveRun = { controller, dispatchId, stopping: false }
    runs.set(canvasId, run)
    const active = () => !controller.signal.aborted && store.isActive(canvasId, dispatchId)
    const emit = (event: Progress, attempt?: UsageAttempt) => {
      if (!active()) return
      const changedGraph = store.checkpoint(canvasId, event, dispatchId, attempt)
      if (attempt) send('usage', attempt, canvasId)
      send('progress', event, canvasId, changedGraph)
    }
    const onUsage = (event: UsageAttempt) => {
      if (!active()) return
      store.usage(canvasId, event, dispatchId)
      send('usage', event, canvasId)
    }
    const onActivity = (event: Activity) => recordActivity(canvasId, event, dispatchId)
    const ask = prompts.responder({ canvasId }, controller.signal)
    // Decision IDs are scoped to this dispatch. Only explicitly pinned answers leave the live session.
    let nextDecision = 0
    const respond: CodexResponder = async (method, params, signal, attempt) => {
      if (!attempt || !active()) throw new Error('This attempt is no longer running.')
      const { nodeId, attemptId } = attempt
      const kind = method === 'item/tool/requestUserInput' ? 'input'
        : method === 'mcpServer/elicitation/request' ? 'elicitation' : 'approval'
      const id = ++nextDecision
      store.pendingDecision(canvasId, dispatchId, { id, nodeId, attemptId, kind })
      try {
        return await ask(method, params, signal, attempt)
      } finally {
        if (active()) store.resolveDecision(canvasId, dispatchId, id)
      }
    }
    let failure: string | undefined
    try {
      const mentionContext = {
        projectId, canvasId, canvases: store.data.canvases,
        live: (nodeId: string, mentions: Mention[]) => liveTurn(projectId, { canvasId, nodeId }, mentions),
      }
      await runGraph(runGraphSnapshot, folder, emit, controller.signal, respond, {
        mode, plan, onUsage, onActivity, mentionContext, resolveProvider: providers.resolve,
        modelPreferences: { agentNode: agentNodeSettings ?? undefined },
        buildBackend: desktopBuilds(folder, GRAPHIT_SOURCE_ROOT, userData),
        onBuildDecisions(decisions) {
          if (!active()) return
          const first = !store.canvas(canvasId).run?.buildDecisions
          sendBuildDecisions(store.publishBuildDecisions(canvasId, dispatchId, decisions), first)
        },
        ...taskCheckout(projectId, folder, nodeId => nodeResultEdits(store.canvas(canvasId), nodeId)),
        atomicCheckpoints: true,
      }).finally(() => settle(canvasId, run))
      // The invoke reply can reach the originating renderer before the last event.
      return store.canvas(canvasId).run
    } catch (error) {
      failure = errorMessage(error)
      throw error
    } finally {
      runs.delete(canvasId)
      // Reattached windows do not receive the original invoke reply.
      send('run-ended', canvasId, dispatchId, failure, owner === connection ? undefined : canvas.run)
      quitIfIdle()
    }
  })
  handle('stop', id => {
    const canvas = store.canvas(id)
    const run = runs.get(canvas.id)
    if (!run) return
    // Keep the user's intent if a failed write needs another try when the runner unwinds.
    run.stopping = true
    settle(canvas.id, run)
  })
  function settle(canvasId: string, { controller, dispatchId, stopping }: ActiveRun) {
    try {
      const canvas = store.canvas(canvasId)
      if (!store.isActive(canvasId, dispatchId) && !stopping) return
      if (!stopping) {
        store.interrupt(canvasId, dispatchId)
        return sendBuildDecisions(canvas.run)
      }
      const running = new Set(canvas.progress.filter(p => p.status === 'running').map(p => p.nodeId))
      const attempts = new Set(canvas.usageAttempts?.filter(a => a.status === 'running').map(a => a.attemptId))
      const before = canvas.graph
      store.stop(canvasId, dispatchId)
      sendBuildDecisions(canvas.run)
      // The aborted runner can no longer publish. Send only the changes saved by Stop.
      for (const attempt of canvas.usageAttempts ?? []) {
        if (attempts.has(attempt.attemptId)) send('usage', attempt, canvasId)
      }
      // Stopping parallel handoffs commits all their completed additions in one undo step.
      let changedGraph = canvas.graph !== before ? canvas.graph : undefined
      for (const event of canvas.progress) {
        if (!running.has(event.nodeId)) continue
        send('progress', event, canvasId, changedGraph)
        changedGraph = undefined
      }
    } finally {
      controller.abort()
    }
  }
  handle('list-providers', () => providers.list())
  handle('save-provider', input => providers.save(input))
  handle('delete-provider', id => {
    const remaining = providers.delete(id)
    if (typeof id === 'string') store.forgetProviderModelPreferences(id)
    return remaining
  })
  handle('codex-status', () => codexStatus())
  handle('list-models', (projectId, provider) => {
    checkProjectId(projectId)
    const folder = store.projectFolder(projectId)
    if (provider !== undefined && (typeof provider !== 'string' || !provider.trim())) throw new Error('Invalid provider.')
    return modelCatalog(folder, provider)
  })

  type ChatSession = {
    controller: AbortController
    session?: ReturnType<typeof createChat>
    busy: boolean
  }
  // The temporary transcript outlives a failed provider session and is never
  // written to the library. Only that transcript is exposed on reconnect.
  type Chat = {
    transcript: LiveChat
    reviews: Map<string, GitReviewState>
    active?: ChatSession
  }
  const chats = new Map<string, Chat>()
  let chatTurns = 0
  handle('compare-experiments', id => compareExperiments(store, chats, id))
  handle('adopt-experiments', (id, request) => gitWrite(() => adoptExperiments(store, id, request)))
  function chatFor(chatId: string, projectId: string) {
    const chat = chats.get(chatId)
    const sameProject = (open: Chat) => open.transcript.projectId === projectId
    if (chat ? !sameProject(chat) : [...chats.values()].some(sameProject)) {
      throw new Error('This message does not belong to the open chat.')
    }
    if (chat) return chat
    // Git review can start in a new Quick Chat before its first message.
    const created: Chat = {
      transcript: { id: chatId, projectId: store.project(projectId).id, turns: [] },
      reviews: new Map(),
    }
    chats.set(chatId, created)
    return created
  }
  // An unsent draft also needs the desktop to stay alive. Only its owner
  // is registered here, keeping the draft entirely in the renderer.
  handle('open-chat', (chatId, projectId) => {
    checkChatId(chatId)
    checkProjectId(projectId)
    chatFor(chatId, projectId)
  })
  function chatProgress(chatId: string, event: ChatProgress) {
    // Codex can reuse the same callback across turns.
    const chat = chats.get(chatId)
    if (!chat?.active?.busy) return
    const { turns } = chat.transcript
    const index = turns.length - 1
    turns[index] = applyChatProgress(turns[index], event)
    send('chat-progress', event, chatId)
  }
  function gitSource(target: unknown, writing: boolean) {
    if (target && typeof target === 'object' && Object.keys(target).length === 2) {
      if ('canvasId' in target && 'nodeId' in target) return store.nodeGit(target.canvasId, target.nodeId)
      if ('chatId' in target && 'projectId' in target) {
        const { chatId, projectId } = target
        checkChatId(chatId)
        checkProjectId(projectId)
        if (writing && !chats.has(chatId)) throw new Error('This chat is no longer open.')
        const chat = chatFor(chatId, projectId)
        return {
          projectId,
          current: () => chats.get(chatId) === chat,
          activity: () => chat.transcript.turns.flatMap(turn => turn.activity),
          review: (file: GitReviewFile) => chat.reviews.get(gitReviewKey(file)),
          save: (file: GitReviewFile, state: GitReviewState) => chat.reviews.set(gitReviewKey(file), state),
        }
      }
    }
    throw new Error('Invalid Git target.')
  }
  function gitContext(target: unknown, writing = false, file?: GitReviewFile) {
    const source = gitSource(target, writing)
    const folder = store.projectFolder(source.projectId)
    const edits = () => source.activity().filter(event => completedEdits(event).length)
    const activity = edits()
    const previous = file && source.review(file)
    const current = () => source.current() && (!file || source.review(file) === previous) &&
      isDeepStrictEqual(activity, edits()) && store.projectFolder(source.projectId) === folder
    const checkout: [folder: string, editedPaths: string[]] = [folder, [...new Set(activity.flatMap(completedEdits))]]
    return { source, folder, activity, previous, current, checkout }
  }
  handle('git-changes', target => gitChanges(...gitContext(target).checkout))
  handle('git-file', (target, request) => gitFile(...gitContext(target).checkout, request))
  handle('git-review', (target, file, action) => gitWrite(async () => {
    if (!validReviewFile(file) || !validReviewAction(action)) throw new Error('Invalid Git review request.')
    const { source, folder, activity, previous, current } = gitContext(target, !!action, file)
    const { review, state } = await gitReview(folder, activity, file, previous, action, current)
    if (state) {
      try {
        if (!current()) throw new Error('The review changed. Refresh Git changes.')
        source.save(file, state)
      } catch (error) {
        const applied = action?.kind === 'reject' ? 'The working tree was updated. ' : ''
        throw new Error(applied + 'Could not save the review. ' + errorMessage(error))
      }
    }
    return review
  }))
  // Closing the last window must not strand an index lock.
  let gitWrites = 0
  async function gitWrite<T>(operation: () => Promise<T>) {
    gitWrites++
    try {
      return await operation()
    } finally {
      gitWrites--
      quitIfIdle()
    }
  }
  handle('git-stage', (target, file, action) => {
    if (!validReviewFile(file) || !validStageAction(action)) throw new Error('Invalid Git staging request.')
    const { folder, activity, previous, current } = gitContext(target, true, file)
    return gitWrite(() => gitStage(folder, activity, file, previous, action, current))
  })
  handle('git-commit-preview', async (target, request) => {
    if (!validCommitRequest(request)) throw new Error('Invalid Git commit request.')
    const { checkout, current } = gitContext(target)
    const preview = await gitCommitPreview(...checkout, request)
    if (!current()) throw new Error('The review changed. Refresh Git changes.')
    return preview
  })
  handle('git-commit', (target, request, action) => {
    if (!validCommitRequest(request) || !request.picks.length || !validCommitAction(action)) {
      throw new Error('Invalid Git commit request.')
    }
    const { checkout, current } = gitContext(target, true)
    return gitWrite(() => gitCommit(...checkout, request, action, current))
  })
  const creating = new Set<ResultOrigin>()
  const closeAfterBranch = new Set<string>()
  const branchingChat = (id: string) => [...creating].some(origin => 'chatId' in origin && origin.chatId === id)
  handle('branch-bases', (origin, output) => resultBranch(store, chats, origin, output).bases())
  handle('branch-result', async (target, output, base, branch, instruction) => {
    const { origin, create } = resultBranch(store, chats, target, output)
    creating.add(origin)
    try {
      const { project, canvas } = await create(join(userData, 'worktrees'), base, branch, instruction)
      send('canvas-proposed', canvas, project)
    } finally {
      creating.delete(origin)
      if ('chatId' in origin && closeAfterBranch.has(origin.chatId) && !branchingChat(origin.chatId)) closeChat(origin.chatId)
      quitIfIdle()
    }
  })
  function closeChat(id: string) {
    closeAfterBranch.delete(id)
    const chat = chats.get(id)
    chat?.active?.controller.abort()
    chats.delete(id)
  }
  handle('close-chat', id => {
    checkChatId(id)
    closeChat(id)
  })
  handle('save-chat-result-notes', (id, index, output, notes) => {
    checkChatId(id)
    const turn = typeof index === 'number' && Number.isSafeInteger(index) && index >= 0
      ? chats.get(id)?.transcript.turns[index] : undefined
    if (!turn || turn.status === 'waiting' || !turn.reply || turn.reply !== output) {
      throw new Error('This result has changed. Select the passage again.')
    }
    if (!validResultNotes(notes, turn.reply)) throw new Error('Invalid result annotation.')
    if (notes.length) turn.resultNotes = notes
    else delete turn.resultNotes
  })
  // Invoke replies can overtake webContents.send. Mark the end of the turn on
  // the same ordered event stream as its activity, steering and usage.
  function handleChat(operation: (...args: unknown[]) => Promise<string>) {
    handle('send-chat', async (turnId, ...args) => {
      chatTurns++
      try {
        return await operation(...args)
      } finally {
        // Close chat can remove the transcript before the worker has drained.
        chatTurns--
        send('chat-finished-' + turnId)
        quitIfIdle()
      }
    })
  }
  handleChat(async (chatId, projectId, message, settings, mentions, context) => {
    checkChatId(chatId)
    checkProjectId(projectId)
    if (typeof message !== 'string' || !message.trim()) throw new Error('Enter a chat message.')
    if (!validModelSettings(settings)) throw new Error('Invalid model settings.')
    if (!validRanges(message, mentions)) throw new Error('Invalid chat mentions.')
    if (!validContext(context)) throw new Error('Invalid chat context.')
    const state = chatFor(chatId, projectId)
    let chat = state.active
    if (chat?.busy) throw new Error('Wait for the current reply before sending another message.')
    const { transcript } = state
    transcript.settings = settings
    // Keep the original ranges and detached mentions for the reconnecting editor.
    transcript.submitted = { draft: { text: message, mentions: mentions ?? [] }, context }
    transcript.turns.push({ text: message.trim(), activity: [], reply: '', status: 'waiting' })
    const end = (status: 'completed' | 'error', reply: string) => {
      if (chats.get(chatId) !== state) return
      const current = transcript.turns.at(-1)!
      current.status = status
      current.reply = reply
      send('chat-ended', chatId, status, reply)
    }
    const controller = chat?.controller ?? new AbortController()
    try {
      const folder = store.projectFolder(projectId)
      if (!chat) {
        chat = { controller, busy: false }
        state.active = chat
      }
      chat.busy = true
      const currentChat = chat
      const onActivity = (event: ChatProgress) => {
        if (!controller.signal.aborted) chatProgress(chatId, event)
      }
      const respond = prompts.responder({ chatId }, controller.signal)
      const draft = { text: message, mentions: activeMentions(mentions, context) }
      let references: ReturnType<typeof chatInput>['references']
      const prompt = () => {
        const docs = store.data.canvases
        const linked = linkedReferences(context, docs, projectId, draft.mentions)
        const input = chatInput(draft, docs, projectId, linked)
        references = input.references
        return input.prompt
      }
      const node = {
        id: chatId, title: '', x: 0, y: 0, context,
        ...chatInstruction(transcript.submitted.draft), modelSettings: settings,
      }
      const event = await runTask({
        node,
        workspace: folder, prompt, signal: controller.signal, respond,
        ...taskCheckout(projectId, folder, () => transcript.turns.at(-1)!.activity.flatMap(completedEdits)),
        chat: () => currentChat.session ??= createChat(folder, controller.signal, respond, {
          onProgress: onActivity,
          // Only completed exchanges belong on a replacement thread. Never replay
          // injected references, tool activity, private prompt answers or errors.
          history: () => transcript.turns.filter(item => item.status === 'completed').map(item => ({
            message: item.text, reply: item.reply,
            steering: item.activity.filter(event => event.kind === 'steer' && !event.sender).map(event => event.text),
          })),
        }),
        // Bind automatic handoff steps to this message, not the lifetime of the chat.
        live: liveTurn(projectId, { chatId }, mentions ?? []), resolveProvider: boundProvider(providers.resolve),
        stepContext: () => ({ references: stepReferences(references) }),
        // Handoff steps run as nodes. Apply the same filtering to their updates and combined reply.
        onActivity: item => currentChat.session?.progress(item),
        onUsage: attempt => onActivity({ kind: 'usage', attempt }),
      })
      controller.signal.throwIfAborted()
      if (event.resultRevisions) transcript.turns.at(-1)!.resultRevisions = event.resultRevisions
      const reply = event.handoff && event.output ? chat.session!.withoutCredentials(event.output) : event.output
      if (event.status !== 'completed' || !reply) throw new Error(reply || 'Codex returned no reply.')
      if (event.handoff) chat.session = undefined
      chat.busy = false
      end('completed', reply)
      return reply
    } catch (error) {
      controller.abort()
      state.active = undefined
      end('error', errorMessage(error))
      throw error
    }
  })
  function quitIfIdle() {
    if (!quitting && !window && !runs.size && !chats.size && !chatTurns && !creating.size && !gitWrites) app.quit()
  }
  function openCanvas() {
    if (quitting) return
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
      // Retain a running chat and any reply that finished while detached
      // until a new window receives it. Other temporary chats can close.
      if (!connection.queue) {
        for (const [id, chat] of chats) {
          if (chat.active?.busy) continue
          // Keep the source available until confirmed creation is saved.
          if (branchingChat(id)) closeAfterBranch.add(id)
          else closeChat(id)
        }
      }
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
    for (const id of chats.keys()) closeChat(id)
    for (const [id, run] of runs) {
      // A real app shutdown must preserve pending decisions before cancelling
      // their live requests, without recording a user Stop.
      try { settle(id, run) } catch (error) { console.error(error) }
    }
  })
  Menu.setApplicationMenu(null)
  openCanvas()
}

if (app.requestSingleInstanceLock()) void app.whenReady().then(startDesktop)
else app.quit()
