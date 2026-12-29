import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
  Activity, BuildPublication, CanvasDoc, ChatProgress, Graph, Graphit, Progress, Project, PromptRequest, SettingsChange,
  SteerTarget, UsageAttempt,
} from './shared'

function unwrap<T>(result: { error?: string; value: T }): T {
  if (result.error !== undefined) throw new Error(result.error)
  return result.value
}

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  return unwrap(await ipcRenderer.invoke(channel, ...args))
}

const graphit: Graphit = {
  load: () => invoke('load'),
  connect: () => invoke('connect'),
  connected: () => invoke('connected'),
  copyText: text => invoke('copy-text', text),
  chooseWorkspace: recoverProjectId => invoke('choose-workspace', recoverProjectId),
  onProjectOpened(callback) {
    const receive = (_event: IpcRendererEvent, ...args: Parameters<typeof callback>) => callback(...args)
    ipcRenderer.on('project-opened', receive)
    return () => ipcRenderer.removeListener('project-opened', receive)
  },
  newCanvas: (projectId, settings, empty) => invoke('new-canvas', projectId, settings, empty),
  setModelPreference: (...args) => invoke('set-model-preference', ...args),
  setChatModelSettings: (...args) => invoke('set-chat-model-settings', ...args),
  onSettingsChanged(callback) {
    const receive = (_event: IpcRendererEvent, change: SettingsChange) => callback(change)
    ipcRenderer.on('settings-changed', receive)
    return () => ipcRenderer.removeListener('settings-changed', receive)
  },
  gitChanges: target => invoke('git-changes', target),
  onGitChanged(callback) {
    const receive = (_event: IpcRendererEvent, ...args: Parameters<typeof callback>) => callback(...args)
    ipcRenderer.on('git-changed', receive)
    return () => ipcRenderer.removeListener('git-changed', receive)
  },
  gitFile: (target, request) => invoke('git-file', target, request),
  gitReview: (target, file, action) => invoke('git-review', target, file, action),
  gitStage: (target, file, action) => invoke('git-stage', target, file, action),
  gitCommitPreview: (target, request) => invoke('git-commit-preview', target, request),
  gitCommit: (target, request, action) => invoke('git-commit', target, request, action),
  branchBases: (...args) => invoke('branch-bases', ...args),
  branchResult: (...args) => invoke('branch-result', ...args),
  compareExperiments: id => invoke('compare-experiments', id),
  adoptExperiments: (id, request) => invoke('adopt-experiments', id, request),
  projectRules: projectId => invoke('project-rules', projectId),
  listPins: projectId => invoke('list-pins', projectId),
  onPinsChanged(callback) {
    const receive = (_event: IpcRendererEvent, ...args: Parameters<typeof callback>) => callback(...args)
    ipcRenderer.on('pins-changed', receive)
    return () => ipcRenderer.removeListener('pins-changed', receive)
  },
  pinResult: (...args) => invoke('pin-result', ...args),
  changePin: (...args) => invoke('change-pin', ...args),
  saveResultNotes: (...args) => invoke('save-result-notes', ...args),
  onResultNotesChanged(callback) {
    const receive = (_event: IpcRendererEvent, ...args: Parameters<typeof callback>) => callback(...args)
    ipcRenderer.on('result-notes-changed', receive)
    return () => ipcRenderer.removeListener('result-notes-changed', receive)
  },
  proposeFollowUp: (...args) => invoke('propose-follow-up', ...args),
  openResultSource: (...args) => invoke('open-result-source', ...args),
  openResultPreview: (...args) => invoke('open-result-preview', ...args),
  openBrowserPreview: (...args) => invoke('open-browser-preview', ...args),
  closeBrowserPreview: url => invoke('close-browser-preview', url),
  onCanvasProposed(callback) {
    const receive = (_event: IpcRendererEvent, canvas: CanvasDoc, project?: Project) => callback(canvas, project)
    ipcRenderer.on('canvas-proposed', receive)
    return () => ipcRenderer.removeListener('canvas-proposed', receive)
  },
  onCanvasEdited(callback) {
    const receive = (_event: IpcRendererEvent, ...args: Parameters<typeof callback>) => callback(...args)
    ipcRenderer.on('canvas-edited', receive)
    return () => ipcRenderer.removeListener('canvas-edited', receive)
  },
  onCanvasRenamed(callback) {
    const receive = (_event: IpcRendererEvent, id: string, title: string, lastInteractedAt?: number) =>
      callback(id, title, lastInteractedAt)
    ipcRenderer.on('canvas-renamed', receive)
    return () => ipcRenderer.removeListener('canvas-renamed', receive)
  },
  setCanvasCompleted: (id, completed) => invoke('set-canvas-completed', id, completed),
  setAutoCompleteDays: days => invoke('set-auto-complete-days', days),
  onCanvasCompletion(callback) {
    const receive = (_event: IpcRendererEvent, ids: string[], completed: boolean, lastInteractedAt?: number) =>
      callback(ids, completed, lastInteractedAt)
    ipcRenderer.on('canvas-completion', receive)
    return () => ipcRenderer.removeListener('canvas-completion', receive)
  },
  reviewCanvas: (...args) => invoke('review-canvas', ...args),
  setTabs: (tabs, activeId, pinnedTabs) => invoke('set-tabs', tabs, activeId, pinnedTabs),
  interact: canvasId => invoke('interact', canvasId),
  setCanvasGroups: (...args) => invoke('set-canvas-groups', ...args),
  save: (...args) => invoke('save', ...args),
  run: (...args) => invoke('run', ...args),
  stop: (canvasId) => invoke('stop', canvasId),
  codexStatus: () => invoke('codex-status'),
  listModels: (projectId, provider) => invoke('list-models', projectId, provider),
  listProviders: () => invoke('list-providers'),
  saveProvider: input => invoke('save-provider', input),
  deleteProvider: id => invoke('delete-provider', id),
  mcpServerStatus: () => invoke('mcp-server-status'),
  createMcpKey: projectIds => invoke('create-mcp-key', projectIds),
  revokeMcpKey: id => invoke('revoke-mcp-key', id),
  getUpdateStatus: () => invoke('get-update-status'),
  checkForUpdates: () => invoke('check-for-updates'),
  async installUpdate(version) {
    const result = await invoke<Awaited<ReturnType<Graphit['installUpdate']>>>('install-update', version)
    if (result.launched) void invoke('update-acknowledged')
    return result
  },
  async sendChat(...args) {
    const turnId = crypto.randomUUID()
    const channel = 'chat-finished-' + turnId
    const finished = new Promise<void>(resolve => ipcRenderer.once(channel, () => resolve()))
    try {
      const result = await ipcRenderer.invoke('send-chat', turnId, ...args)
      // Keep the turn's listeners until its last progress event has arrived.
      await finished
      return unwrap<string>(result)
    } finally {
      ipcRenderer.removeAllListeners(channel)
    }
  },
  openChat: (chatId, projectId) => invoke('open-chat', chatId, projectId),
  closeChat: (chatId) => invoke('close-chat', chatId),
  saveChatResultNotes: (...args) => invoke('save-chat-result-notes', ...args),
  steer: (steerId, message, mentions) => invoke('steer', steerId, message, mentions),
  onSteerReady(callback) {
    const receive = (_event: IpcRendererEvent, target: SteerTarget, steerId: string) => callback(target, steerId)
    ipcRenderer.on('steer-ready', receive)
    return () => ipcRenderer.removeListener('steer-ready', receive)
  },
  answerPrompt: (...args) => invoke('answer-prompt', ...args),
  onPrompt(callback) {
    const receive = (_event: IpcRendererEvent, requests: PromptRequest[]) => callback(requests)
    ipcRenderer.on('prompt', receive)
    return () => ipcRenderer.removeListener('prompt', receive)
  },
  onProgress(callback) {
    const receive = (_event: IpcRendererEvent, progress: Progress, canvasId: string, graph?: Graph) =>
      callback(progress, canvasId, graph)
    ipcRenderer.on('progress', receive)
    return () => ipcRenderer.removeListener('progress', receive)
  },
  onUsage(callback) {
    const receive = (_event: IpcRendererEvent, attempt: UsageAttempt, canvasId: string) => callback(attempt, canvasId)
    ipcRenderer.on('usage', receive)
    return () => ipcRenderer.removeListener('usage', receive)
  },
  onActivity(callback) {
    const receive = (_event: IpcRendererEvent, activity: Activity, canvasId: string) => callback(activity, canvasId)
    ipcRenderer.on('activity', receive)
    return () => ipcRenderer.removeListener('activity', receive)
  },
  onBuildDecisions(callback) {
    const receive = (_event: IpcRendererEvent, update: BuildPublication) => callback(update)
    ipcRenderer.on('build-decisions', receive)
    return () => ipcRenderer.removeListener('build-decisions', receive)
  },
  onRunStarted(callback) {
    const receive = (_event: IpcRendererEvent, ...args: Parameters<typeof callback>) => callback(...args)
    ipcRenderer.on('run-started', receive)
    return () => ipcRenderer.removeListener('run-started', receive)
  },
  onRunStopping(callback) {
    const receive = (_event: IpcRendererEvent, ...args: Parameters<typeof callback>) => callback(...args)
    ipcRenderer.on('run-stopping', receive)
    return () => ipcRenderer.removeListener('run-stopping', receive)
  },
  onRunEnded(callback) {
    const receive = (_event: IpcRendererEvent, canvasId: string, dispatchId: string, error?: string, run?: CanvasDoc['run']) =>
      callback(canvasId, dispatchId, error, run)
    ipcRenderer.on('run-ended', receive)
    return () => ipcRenderer.removeListener('run-ended', receive)
  },
  onChatSession(callback) {
    const receive = (_event: IpcRendererEvent, ...args: Parameters<typeof callback>) => callback(...args)
    ipcRenderer.on('chat-session', receive)
    return () => ipcRenderer.removeListener('chat-session', receive)
  },
  onChatProgress(callback) {
    const receive = (_event: IpcRendererEvent, progress: ChatProgress, chatId: string) => callback(progress, chatId)
    ipcRenderer.on('chat-progress', receive)
    return () => ipcRenderer.removeListener('chat-progress', receive)
  },
  onChatEnded(callback) {
    const receive = (_event: IpcRendererEvent, chatId: string, status: 'completed' | 'error', reply: string) =>
      callback(chatId, status, reply)
    ipcRenderer.on('chat-ended', receive)
    return () => ipcRenderer.removeListener('chat-ended', receive)
  },
}

if (process.isMainFrame) contextBridge.exposeInMainWorld('graphit', graphit)
