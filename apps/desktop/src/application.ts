import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { applyChatProgress, chatInstruction, type DesktopSession, type LiveChat } from './background'
import { BrowserPreviews } from './browser-preview'
import { declaredNeed } from './build-needs'
import { chatInput, chatPrompt, stepReferences, validRanges, type Draft } from './canvas-mentions'
import { codexStatus, createChat, listModels, type Live } from './codex'
import { adoptExperiments, compareExperiments, listExperimentGroups } from './comparison'
import { steerActivity, steeringText } from './codex-activity'
import type { CodexAnswer, CodexResponder } from './codex-request'
import { completedEdits, nodeResultEdits, resultBranch } from './experiment'
import { ExternalTargetError, parseExternalTarget, resolveExternalTarget, targetUnavailable } from './external-targets'
import { gitAccess, type GitAccess } from './git-access'
import { gitChanges, gitFile, type GitWorkspace } from './git-changes'
import { gitCommit, gitCommitPreview, validCommitAction, validCommitRequest } from './git-commit'
import { gitReview, type GitReviewState } from './git-review'
import { gitStage } from './git-stage'
import { gitReviewKey, type GitReviewAction, type GitReviewFile, type GitStageAction, type GitTarget } from './git-types'
import type { createGitHubUpdates } from './github-updates'
import { resultRevisions } from './git-worktree'
import { editGraph, task, type GraphEdit } from './graph-edits'
import { historyStep, reviewedHistory, updatedGroups, type GraphHistory } from './graph-history'
import { checkGraph, validModelSettings } from './graph-store'
import { minute } from './interaction-time'
import { LibraryStore, type ProjectAccess } from './library'
import { LiveCanvases } from './live-canvases'
import { McpHost } from './mcp-host'
import { chooseCanvasModel, chooseModel, resolveModelSettings, supportedModelSettings } from './model-preferences'
import { activeMentions, contextForMentions, linkedReferences, validContext } from './node-context'
import { editNodeInputs, pinChoices as chatPins, readNodeInputs, type NodeInputPatch } from './node-inputs'
import { pinChoices, pinResult } from './pin-sources'
import { checkResume, RunReadinessError } from './plan'
import { pinsFor } from './project-pins'
import { projectRules, type GraphitSource } from './project-rules'
import { decisionKind, PromptRegistry, sameTarget } from './prompt-registry'
import { boundProvider, ProviderStore } from './providers'
import { checkChatSelections } from './quick-chat'
import { previewSnapshot, validResultNotes, type ResultEvidence } from './result-evidence'
import { inlinePreview, openResultPreview, openResultSource } from './result-source'
import { RunFollow } from './run-follow'
import type { RunState } from './run-state'
import { activityView, chatUsageView, runPlanView } from './run-view'
import { runGraph, runTask } from './runner'
import {
  isManagedProvider, type Activity, type CanvasBase, type CanvasDoc, type ChatProgress, type ChoicePin, type Graph, type Graphit, type Library,
  type Mention, type ModelSettings, type ModelSettingsTarget, type OpenedProject, type Progress, type Project, type PromptRequest,
  type ResultOrigin, type RunMode, type SettingsChange, type SteerTarget, type UpdateState, type UsageAttempt,
} from './shared'

type EventArgs<Key extends Extract<keyof Graphit, `on${string}`>> = Parameters<Parameters<Required<Graphit>[Key]>[0]>
export type ApplicationEvent =
  | ['project-opened', ...EventArgs<'onProjectOpened'>]
  | ['canvas-proposed', ...EventArgs<'onCanvasProposed'>]
  | ['canvas-edited', ...EventArgs<'onCanvasEdited'>]
  | ['canvas-renamed', ...EventArgs<'onCanvasRenamed'>]
  | ['canvas-completion', ...EventArgs<'onCanvasCompletion'>]
  | ['settings-changed', ...EventArgs<'onSettingsChanged'>]
  | ['pins-changed', ...EventArgs<'onPinsChanged'>]
  | ['result-notes-changed', ...EventArgs<'onResultNotesChanged'>]
  | ['git-changed', ...EventArgs<'onGitChanged'>]
  | ['prompt', ...EventArgs<'onPrompt'>]
  | ['steer-ready', ...EventArgs<'onSteerReady'>]
  | ['usage', ...EventArgs<'onUsage'>]
  | ['progress', ...EventArgs<'onProgress'>]
  | ['activity', ...EventArgs<'onActivity'>]
  | ['build-decisions', ...EventArgs<'onBuildDecisions'>]
  | ['run-started', ...EventArgs<'onRunStarted'>]
  | ['run-stopping', ...EventArgs<'onRunStopping'>]
  | ['run-ended', ...EventArgs<'onRunEnded'>]
  | ['chat-session', ...EventArgs<'onChatSession'>]
  | ['chat-changed', chatId: string]
  | ['chat-progress', ...EventArgs<'onChatProgress'>]
  | ['chat-ended', ...EventArgs<'onChatEnded'>]

type Observer = (...event: ApplicationEvent) => void
type McpSettings = 'mcpServerStatus' | 'createMcpKey' | 'revokeMcpKey'
type UserOperations = Omit<Required<Graphit>, 'connect' | 'connected' | 'copyText' | 'chooseWorkspace' | 'answerPrompt' | McpSettings | `on${string}`> & {
  openProject(folder: string, recoverProjectId?: string): Promise<OpenedProject>
  snapshot(): DesktopSession
  subscribe(observer: Observer): () => void
}

export type DesktopApplication = UserOperations & Pick<Graphit, 'answerPrompt' | McpSettings>

export type ChatView = ReturnType<typeof chatUsageView> & {
  projectId: string
  chatId: string
  revision: number
  turn: number
  turns: LiveChat['turns']
  submitted?: LiveChat['submitted']
  modelSettings: ModelSettings | null
  needsInput: boolean
  pins: ReturnType<typeof chatPins>
}

// For the authorized external MCP adapter only. Neither surface is a worker
// capability. No caller-supplied role, tool name or argument can change it.
type QuestionAnswer = CodexAnswer & { action: 'send' | 'cancel' }
export type LiveTarget = { projectId: string } & SteerTarget
type LiveTurnView = { steerId?: string; requests: ReturnType<PromptRegistry['liveRequests']> }
type ModelSelection = { modelSettings: ModelSettings | null; effective: ModelSettings | null }
type CanvasTarget = { projectId: string; canvasId: string }
type DispatchTarget = CanvasTarget & { runId: string; dispatchId: string }
type RunTarget = CanvasTarget & { runId?: string; dispatchId?: string }
type RunAcknowledgement = DispatchTarget & { acknowledged: true }
type GitCommands = {
  [K in keyof Graphit & `git${string}`]: Graphit[K] extends (target: GitTarget, ...args: infer Args) => infer Result
    ? (...args: Args) => Result : never
}
type ExperimentCommands = Pick<Graphit, 'branchBases' | 'compareExperiments' | 'adoptExperiments'> & {
  branchResult(...args: Parameters<Graphit['branchResult']>): Promise<{ project: Project; canvas: CanvasDoc }>
}
type ScopedCommands = keyof GitCommands | keyof ExperimentCommands
export type ExternalApplication = Omit<UserOperations, 'openProject' | 'newCanvas' | 'setChatModelSettings' | 'installUpdate' | ScopedCommands> & {
  installUpdate(version: string, signal: AbortSignal): ReturnType<Graphit['installUpdate']>
  gitFor(target: LiveTarget, includeProject: ProjectAccess, allProjects: () => boolean): GitCommands
  experimentsFor(scope: GitAccess): Pick<ExperimentCommands, 'branchBases' | 'branchResult'> & {
    experimentGroups(): ReturnType<typeof listExperimentGroups>
    compareExperiments(): ReturnType<Graphit['compareExperiments']>
    adoptExperiments(request: Parameters<Graphit['adoptExperiments']>[1]): ReturnType<Graphit['adoptExperiments']>
  }
  planRun(target: CanvasTarget & { nodeId?: string }): ReturnType<typeof runPlanView>
  launchRun(target: CanvasTarget, mode: RunMode, connectionId: string, requestId: string):
    Promise<RunAcknowledgement & { mode: RunMode; replayed: boolean }>
  stopRun(target: DispatchTarget): Promise<RunAcknowledgement>
  getRun(target: RunTarget): ReturnType<RunFollow['read']>
  getActivity(target: CanvasTarget & { nodeId?: string }): ReturnType<typeof activityView>
  waitRun(target: DispatchTarget, options: Parameters<RunFollow['wait']>[0]): ReturnType<RunFollow['wait']>
  getModelSettings(target: ModelSettingsTarget): Promise<ModelSelection>
  setModelSettings(target: ModelSettingsTarget, settings?: ModelSettings, connectionId?: string): Promise<ModelSelection>
  openQuickChat(projectId: string): Promise<ChatView>
  getQuickChat(projectId: string, chatId: string): ChatView
  startQuickChat(...args: Parameters<Graphit['sendChat']>): Promise<ChatView>
  closeQuickChat(projectId: string, chatId: string): Promise<void>
  openProject(folder: string, includeProject?: ProjectAccess, recoverProjectId?: string): Promise<OpenedProject>
  newCanvas(projectId: string, modelSettings?: ModelSettings, includeProject?: ProjectAccess, empty?: boolean): Promise<CanvasDoc>
  proposeCanvas(projectId: string, input: unknown, includeProject?: ProjectAccess): Promise<CanvasDoc>
  proposeResultFollowUp(projectId: string, instruction: string, evidence: ResultEvidence, includeProject: ProjectAccess): Promise<CanvasDoc>
  resultPreview(projectId: string, source: string, html?: string): ReturnType<typeof previewSnapshot>
  graphHistory(canvasId: string, connectionId: string): { canUndo: boolean; canRedo: boolean }
  travelGraph(canvasId: string, connectionId: string, direction: 'undo' | 'redo'): Promise<void>
  editGraph(canvasId: string, edit: GraphEdit, connectionId?: string): Promise<{ nodeId?: string; groupId?: string }>
  getNodeInputs(canvasId: string, nodeId: string): Promise<ReturnType<typeof readNodeInputs>>
  setNodeInputs(canvasId: string, nodeId: string, patch: NodeInputPatch, connectionId?: string): Promise<ReturnType<typeof readNodeInputs>>
  renameCanvas(canvasId: string, title: string, connectionId?: string): Promise<void>
  getLiveTurn(target: LiveTarget): LiveTurnView
  steerLive(target: LiveTarget, steerId: string, message: string, mentions: Mention[] | undefined, connectionId: string): Promise<void>
  answerLiveQuestion(target: LiveTarget, id: number, attemptId: string, answer: QuestionAnswer | null, pins?: ChoicePin[]): Promise<void>
  answerQuestion(id: number, attemptId: string, answer: QuestionAnswer | null, pins?: ChoicePin[]): Promise<void>
}

type ApplicationOptions = {
  userData: string
  sourceRoot: GraphitSource
  safeStorage: ConstructorParameters<typeof ProviderStore>[1]
  previews?: BrowserPreviews
  openWeb?: (href: string) => Promise<void>
  updates?: ReturnType<typeof createGitHubUpdates> & {
    currentVersion: string
    confirm(version: string, external: boolean): Promise<boolean>
    launch(installer: string, version: string, external: boolean): Promise<void>
  }
  onIdle?: () => void
}

function eventStream({ defer = false } = {}) {
  const subscriptions = new Set<Observer>()
  function subscribe(observer: Observer) {
    const notify: Observer = (...event) => observer(...event)
    subscriptions.add(notify)
    return () => { subscriptions.delete(notify) }
  }
  async function deliver(notify: Observer, event: ApplicationEvent) {
    // Capture at publication. An external callback may immediately issue a
    // command, so let all subscriptions receive events in publication order.
    const copy = structuredClone(event)
    if (defer) await Promise.resolve()
    if (subscriptions.has(notify)) await notify(...copy)
  }
  function publish(...event: ApplicationEvent) {
    // A disconnected client or a failed notification must never affect
    // another client, the worker, or the next saved checkpoint.
    for (const notify of subscriptions) {
      void deliver(notify, event).catch(() => console.error('Could not deliver a Graphit event.'))
    }
  }
  return { subscribe, publish, clear: () => subscriptions.clear() }
}

// Older desktop runs could stop before a task started because an automatic
// build or worker switch failed. Retire those blockers for every client while
// preserving the dispatch, checkpoints and any actual task failures.
function restoreProjectNeeds({ run }: CanvasDoc) {
  if (!run?.buildDecisions || (run.status !== 'interrupted' && run.status !== 'failed')) return
  const blocked = new Set<string>()
  run.buildDecisions = run.buildDecisions.map(decision => {
    if (decision.state !== 'failed' && decision.state !== 'confirmed') return decision
    blocked.add(decision.childId)
    return declaredNeed(decision.childId, decision.need)
  })
  if (!blocked.size) return
  const completed = new Set(run.nodes.filter(node => node.status === 'completed').map(node => node.nodeId))
  for (const node of run.nodes) {
    if (node.status === 'waiting' && blocked.has(node.nodeId) && node.parents.every(id => completed.has(id))) {
      node.status = 'ready'
    }
  }
}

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

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

// The process that holds the profile lock creates this owner once. Connecting
// never constructs a second store, prompt registry or set of workers.
export function createApplication({
  userData, sourceRoot, safeStorage, previews = new BrowserPreviews(() => {}), openWeb, updates, onIdle,
}: ApplicationOptions) {
  let closed = false
  let completionTimer: NodeJS.Timeout | undefined
  let desktopOrigin = Symbol()
  const externalOrigin = Symbol()
  const desktopEvents = eventStream()
  const externalEvents = eventStream({ defer: true })
  const follows = new Map<string, RunFollow>()
  function send(...event: ApplicationEvent) {
    const [kind, item, id] = event
    if (kind === 'activity') follows.get(id)?.publish({ kind, nodeId: item.nodeId, entryId: item.id })
    if (kind === 'usage') follows.get(id)?.publish({ kind, nodeId: item.nodeId, attemptId: item.attemptId, status: item.status })
    if (kind === 'progress') follows.get(id)?.publish({ kind, nodeId: item.nodeId, status: item.status })
    if (kind === 'build-decisions') follows.get(item.canvasId)?.publish({ kind })
    desktopEvents.publish(...event)
    externalEvents.publish(...event)
  }

  let store: LibraryStore
  const providers = new ProviderStore(userData, safeStorage)
  const mcp = new McpHost(userData, notifyIdle)
  const live = new LiveCanvases(() => store.data.canvases, logSteer, proposeCanvas(),
    command((id: string, nodeId: string, patch: Pick<NodeInputPatch, 'title' | 'instruction'>) => {
      const { graph } = applyAgentEdit(id, { kind: 'edit', nodeId, ...patch })
      const { title, instruction } = task(graph, nodeId)
      return { title, instruction }
    }),
    command((id: string, edit: GraphEdit) => applyAgentEdit(id, edit).result))
  type ActiveRun = { controller: AbortController; dispatchId: string; stopping: boolean; connectionId?: string }
  const runs = new Map<string, ActiveRun>()
  type ChatSession = {
    controller: AbortController
    session?: ReturnType<typeof createChat>
    busy: boolean
  }
  // The temporary transcript outlives a failed provider session and is never
  // written to the library. Only that transcript is exposed on reconnect.
  type Chat = {
    transcript: LiveChat
    revision: number
    reviews: Map<string, GitReviewState>
    active?: ChatSession
  }
  const chats = new Map<string, Chat>()
  // An in-flight renderer send or Git read can otherwise recreate a chat
  // before the external close notification reaches that window.
  const externallyClosed = new Set<string>()
  let chatTurns = 0
  const creating = new Set<ResultOrigin>()
  const closeAfterBranch = new Set<string>()
  const branchingChat = (id: string) => [...creating].some(origin => 'chatId' in origin && origin.chatId === id)

  function completeInactiveCanvases() {
    const ids = store.completeInactiveCanvases()
    if (ids.length) send('canvas-completion', ids, true)
  }
  function modelCatalog(folder: string | undefined, provider?: string, sourceFolder?: string) {
    // Managed IDs resolve to one profile-wide provider. Codex routes can vary by folder.
    if (provider && isManagedProvider(provider)) return providers.listModels(provider)
    if (folder === undefined) throw new Error('Choose a project to list Codex models.')
    return listModels(folder, provider, sourceFolder)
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
    if (closed) throw new Error('Graphit has shut down.')
    if (updateState?.operation === 'launching') throw new Error('Graphit is closing for an update.')
    if (!store) {
      store = new LibraryStore(userData, canvasModelAvailable,
        canvas => send('canvas-edited', canvas, 'checkpoints'))
      store.data.canvases.forEach(restoreProjectNeeds)
      completionTimer = setInterval(completeInactiveCanvases, minute)
      completionTimer.unref()
    }
    return store
  }
  function load() {
    library()
    completeInactiveCanvases()
    return store.data
  }

  function currentSession(data: Library): DesktopSession {
    return {
      ...data,
      live: {
        runs: Array.from(runs, ([canvasId, { dispatchId, stopping }]) => ({ canvasId, dispatchId, stopping })),
        prompts: pendingPrompts,
        steers: Array.from(steers, ([steerId, { target }]) => ({ steerId, target })),
        chats: Array.from(chats.values(), ({ transcript }) => transcript),
      },
    }
  }
  // In-process callers can edit a returned graph directly. Capture its original
  // immutable graph and groups before the caller mutates that detached copy.
  // IPC callers send the base explicitly, since identity cannot cross IPC.
  const copies = new WeakMap<Graph, CanvasBase>()
  function remember(graph: Graph, source: CanvasBase) {
    copies.set(graph, { graph: source.graph, groups: source.groups })
  }
  function readCopy<T extends Library>(data: T): T {
    const copy = structuredClone(data)
    data.canvases.forEach((canvas, index) => remember(copy.canvases[index].graph, canvas))
    return copy
  }
  function copyCanvas(canvas: CanvasDoc) {
    const copy = structuredClone(canvas)
    remember(copy.graph, canvas)
    return copy
  }
  function snapshot(data: Library) {
    return readCopy(currentSession(data))
  }
  function workspaceFolder() {
    const active = library().data.activeId
    return active ? store.project(store.canvas(active).projectId).folder || undefined : undefined
  }
  function attachDesktop() {
    const session = snapshot(load())
    desktopOrigin = Symbol()
    externallyClosed.clear()
    closeAfterBranch.clear()
    return session
  }
  function detachDesktop() {
    desktopOrigin = Symbol()
    // Keep running chats and replies that finish while detached until the
    // next desktop session. An external observer has no close-chat intent.
    for (const [id, chat] of chats) {
      if (chat.active?.busy) continue
      // Keep the source available until confirmed creation is saved.
      if (branchingChat(id)) closeAfterBranch.add(id)
      else closeChat(id)
    }
  }

  let pendingPrompts: PromptRequest[] = []
  const prompts = new PromptRegistry((requests, changed, pending) => {
    pendingPrompts = requests
    if (changed.canvasId !== undefined) {
      const { canvasId, nodeId, attemptId, id: requestId } = changed
      follows.get(canvasId)?.publish({ kind: 'prompt', nodeId, attemptId, requestId, pending })
    } else {
      const chat = chats.get(changed.chatId)
      if (chat) chatChanged(chat)
    }
    send('prompt', requests)
  }, (request, entries) => {
    const { projectId } = store.canvas(request.canvasId)
    updatePins(projectId, () => pinChoices(store, request, entries))
  })
  function promptReply(target?: SteerTarget) {
    if (!target) return
    const event = { id: randomUUID(), kind: 'prompt-reply' as const, text: '' }
    if ('chatId' in target) chatProgress(target.chatId, event)
    else recordActivity(target.canvasId, { ...event, nodeId: target.nodeId })
  }
  function recordActivity(canvasId: string, event: Activity, dispatchId = runs.get(canvasId)?.dispatchId) {
    if (!dispatchId || !store.isActive(canvasId, dispatchId)) return
    const item = store.activity(canvasId, event, dispatchId)
    if (item) send('activity', item, canvasId)
  }
  function logSteer(target: SteerTarget, text: string, sender?: string, connectionId?: string) {
    const event = steerActivity(text, sender, connectionId)
    if ('chatId' in target) chatProgress(target.chatId, event)
    else recordActivity(target.canvasId, { ...event, nodeId: target.nodeId })
  }
  function activeAttempt(target: SteerTarget) {
    if ('chatId' in target) {
      const chat = chats.get(target.chatId)
      if (!chat?.active?.busy || chat.active.controller.signal.aborted) return
      const attempt = chat.transcript.turns.at(-1)?.usageAttempts?.at(-1)
      return attempt?.status === 'running' ? attempt.attemptId : undefined
    }
    const { canvasId, nodeId } = target
    const run = runs.get(canvasId)
    if (!run || run.stopping || run.controller.signal.aborted || !store.isActive(canvasId, run.dispatchId)) return
    const canvas = store.canvas(canvasId)
    const node = canvas.run?.nodes.find(node => node.nodeId === nodeId)
    const attempt = canvas.usageAttempts?.findLast(item => item.nodeId === nodeId)
    if (node?.status === 'running' && attempt?.status === 'running' && node.attemptIds.at(-1) === attempt.attemptId) {
      return attempt.attemptId
    }
  }

  const steers = new Map<string, {
    target: SteerTarget; attemptId: string; deliver: (draft: Draft, connectionId?: string) => Promise<void>
  }>()
  function getLiveTurn(target: LiveTarget): LiveTurnView {
    resolveExternalTarget(currentSession(library().data), target)
    if (!('chatId' in target || 'nodeId' in target)) throw new ExternalTargetError(targetUnavailable)
    const attemptId = activeAttempt(target)
    if (!attemptId) return { requests: [] }
    const requests = prompts.liveRequests(target, attemptId)
    if (requests.length) return { requests }
    const current = Array.from(steers).find(([, entry]) =>
      entry.attemptId === attemptId && sameTarget(target, entry.target))
    return { ...(current && { steerId: current[0] }), requests }
  }

  function sendSteer(steerId: string, message: string, mentions?: Mention[], connectionId?: string) {
    const steer = typeof steerId === 'string' && steers.get(steerId)
    if (!steer || activeAttempt(steer.target) !== steer.attemptId) throw new ExternalTargetError('This turn is no longer running.')
    // A question can arrive before the renderer replaces this turn's composer.
    if (pendingPrompts.some(request => sameTarget(steer.target, request))) {
      throw new ExternalTargetError('Resolve the pending request before steering this turn.')
    }
    if (typeof message !== 'string' || !message.trim()) throw new ExternalTargetError('Enter a message.')
    if (!validRanges(message, mentions)) throw new ExternalTargetError('Invalid message mentions.')
    return steer.deliver({ text: message, mentions: mentions ?? [] }, connectionId)
  }

  function liveTurn(projectId: string, target: SteerTarget, mentions: Mention[]) {
    const source = 'canvasId' in target ? target : undefined
    const turn: Live = {
      call: live.forMentions(projectId, mentions, source),
      liveCanvasIds: () => turn.call?.canvasIds ?? [],
      projectPins: () => pinsFor(store.project(projectId), source?.canvasId, source?.nodeId),
      onSteer(steer) {
        const attemptId = activeAttempt(target)
        if (!attemptId) return () => {}
        const unregister = source && live.register(source.canvasId, source.nodeId, steer)
        const steerId = randomUUID()
        const deliver = async (draft: Draft, connectionId?: string) => {
          let input = draft
          if (connectionId) {
            checkChatSelections(store.data, store.project(projectId), draft.mentions)
            const text = steeringText({ text: draft.text, connectionId })
            const shift = text.length - draft.text.length
            input = {
              text, mentions: draft.mentions.map(ref => ({ ...ref, start: ref.start + shift, end: ref.end + shift })),
            }
          }
          await steer(chatPrompt(input, store.data.canvases, projectId))
          if (!steers.has(steerId) || activeAttempt(target) !== attemptId) {
            throw new Error('This turn ended before delivery was confirmed.')
          }
          logSteer(target, draft.text, undefined, connectionId)
          turn.developerSteering ??= []
          turn.developerSteering.push(steeringText({ text: draft.text.trim(), connectionId }))
          // Only confirmed user messages can extend this turn's canvas access.
          if (draft.mentions.length) {
            mentions = mentions.concat(draft.mentions)
            turn.call = live.forMentions(projectId, mentions, source)
          }
        }
        steers.set(steerId, { target, attemptId, deliver })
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
  function sendSettledActivity(canvas: CanvasDoc, previous: Activity[]) {
    // A checkpoint can close open tools and subagents before the rest of the graph finishes.
    if (canvas.activity === previous) return
    canvas.activity.forEach((item, index) => {
      if (item !== previous[index]) send('activity', item, canvas.id)
    })
  }
  function startRun(origin: symbol, graph: Graph, id: string, requestedMode: RunMode,
    request?: { key: string; connectionId: string }, base?: CanvasBase) {
    const canvas = store.canvas(id)
    const { id: canvasId } = canvas
    if (runs.has(canvasId)) throw new RunReadinessError('This canvas is already running.')
    const mode = runMode(requestedMode)
    checkGraph(graph)
    // The editor saves its current draft on Run. External edits are explicit:
    // a stale Run, Resume or Retry must never overwrite the saved graph.
    if (origin === externalOrigin) {
      if (!isDeepStrictEqual(canvas.graph, graph)) throw new Error('This canvas has changed. Refresh the canvas before running it.')
    } else {
      save(graph, canvasId, { origin, base })
    }
    if (mode === 'resume') checkResume(graph, canvas.progress)
    const { plan } = store.dispatch(canvasId, mode, request?.key)
    const { id: runId, dispatchId } = canvas.run!
    const run: ActiveRun = { controller: new AbortController(), dispatchId, stopping: false, connectionId: request?.connectionId }
    runs.set(canvasId, run)
    follows.set(canvasId, new RunFollow(canvas, () => ({
      stopping: run.stopping, prompts: prompts.metadata(canvasId),
    })))
    desktopEvents.publish('run-started', canvas.run!, canvas.progress, origin === desktopOrigin)
    if (origin !== externalOrigin) externalEvents.publish('run-started', canvas.run!, canvas.progress)
    return { runId, dispatchId, completion: executeRun(origin, canvas, run, plan) }
  }

  async function executeRun(
    origin: symbol, canvas: CanvasDoc, run: ActiveRun, plan: ReturnType<LibraryStore['dispatch']>['plan'],
  ) {
    const { id: canvasId, projectId } = canvas
    const { mode, folder, graph: runGraphSnapshot, agentNodeSettings } = canvas.run!
    const { controller, dispatchId } = run
    const active = () => !controller.signal.aborted && store.isActive(canvasId, dispatchId)
    const emit = (event: Progress, attempt?: UsageAttempt) => {
      if (!active()) return
      const { graph: before, activity } = canvas
      const changedGraph = store.checkpoint(canvasId, event, dispatchId, attempt)
      if (changedGraph) recordGraphChange(canvas, before, canvas.groups, run.connectionId)
      sendSettledActivity(canvas, activity)
      if (attempt) send('usage', attempt, canvasId)
      send('progress', event, canvasId, changedGraph)
    }
    const onUsage = (event: UsageAttempt) => {
      if (!active()) return
      const { activity } = canvas
      store.usage(canvasId, event, dispatchId)
      sendSettledActivity(canvas, activity)
      send('usage', event, canvasId)
    }
    const onActivity = (event: Activity) => recordActivity(canvasId, event, dispatchId)
    const ask = prompts.responder({ canvasId }, controller.signal)
    // Decision IDs are scoped to this dispatch. Only explicitly pinned answers leave the live session.
    let nextDecision = 0
    const respond: CodexResponder = async (method, params, signal, attempt) => {
      if (!attempt || !active()) throw new Error('This attempt is no longer running.')
      const { nodeId, attemptId } = attempt
      const kind = decisionKind(method)
      const id = ++nextDecision
      store.pendingDecision(canvasId, dispatchId, { id, nodeId, attemptId, kind })
      try {
        return await ask(method, params, signal, attempt)
      } finally {
        if (active()) store.resolveDecision(canvasId, dispatchId, id)
      }
    }
    async function execute() {
      const mentionContext = {
        projectId, canvasId, canvases: store.data.canvases,
        live: (nodeId: string, mentions: Mention[]) => liveTurn(projectId, { canvasId, nodeId }, mentions),
      }
      await runGraph(runGraphSnapshot, folder, emit, controller.signal, respond, {
        mode, plan, onUsage, onActivity, mentionContext, resolveProvider: providers.resolve,
        modelPreferences: { agentNode: agentNodeSettings ?? undefined },
        onBuildDecisions(decisions) {
          if (!active()) return
          const first = !store.canvas(canvasId).run?.buildDecisions
          sendBuildDecisions(store.publishBuildDecisions(canvasId, dispatchId, decisions), first)
        },
        ...taskCheckout(projectId, folder, nodeId => nodeResultEdits(store.canvas(canvasId), nodeId)),
        atomicCheckpoints: true,
      })
    }
    let failure: string | undefined
    try {
      await execute().finally(() => settle(canvasId, run))
      // The invoke reply can reach the originating renderer before the last event.
      return store.canvas(canvasId).run
    } catch (error) {
      failure = errorMessage(error)
      throw error
    } finally {
      runs.delete(canvasId)
      follows.get(canvasId)?.publish({ kind: 'run-ended', status: canvas.run!.status })
      // Only the initiating window gets the final state in its invoke reply.
      desktopEvents.publish('run-ended', canvasId, dispatchId, failure, origin === desktopOrigin ? undefined : canvas.run)
      externalEvents.publish('run-ended', canvasId, dispatchId, failure, canvas.run)
      notifyIdle()
    }
  }

  function stop(origin: symbol, canvasId: string) {
    const run = runs.get(store.canvas(canvasId).id)
    if (!run) return
    // Keep the user's intent if a failed write needs another try when the runner unwinds.
    run.stopping = true
    follows.get(canvasId)?.publish({ kind: 'run-stopping' })
    if (origin === externalOrigin) desktopEvents.publish('run-stopping', canvasId, run.dispatchId)
    else externalEvents.publish('run-stopping', canvasId, run.dispatchId)
    settle(canvasId, run)
  }

  function savedCanvas(input: CanvasTarget) {
    const target = parseExternalTarget(input)
    if (!('canvasId' in target) || 'nodeId' in target) throw new ExternalTargetError(targetUnavailable)
    const { projects, canvases } = library().data
    const matches = canvases.filter(doc => doc.id === target.canvasId)
    if (matches.length !== 1 || matches[0].projectId !== target.projectId ||
      projects.filter(project => project.id === target.projectId).length !== 1) throw new ExternalTargetError(targetUnavailable)
    return matches[0]
  }

  function planRun({ nodeId, ...target }: CanvasTarget & { nodeId?: string }) {
    const canvas = savedCanvas(target)
    if (runs.has(canvas.id)) return runPlanView(canvas, 'This canvas is already running.', nodeId)
    let prior: CanvasDoc
    try {
      prior = store.runInputs(canvas.id).prior
    } catch {
      return runPlanView(canvas, 'Could not check the project folder or linked inputs.', nodeId)
    }
    return runPlanView(canvas, prior, nodeId)
  }

  function launchRun(target: CanvasTarget, mode: RunMode, connectionId: string, requestId: string) {
    const canvas = savedCanvas(target)
    if (typeof connectionId !== 'string' || !connectionId.trim() || typeof requestId !== 'string' || !requestId.trim()) {
      throw new ExternalTargetError('Supply a nonblank requestId for this connection.')
    }
    if (mode !== 'run' && mode !== 'resume' &&
      (typeof mode?.retry !== 'string' || !mode.retry.trim() || Object.keys(mode).length !== 1)) {
      throw new ExternalTargetError('Choose Run, Resume or a node to retry.')
    }
    // Check and commit in one synchronous turn, before publishing any events.
    // A late retry still names its original dispatch, even after a fresh run.
    const key = createHash('sha256').update(JSON.stringify([connectionId, canvas.projectId, canvas.id, requestId])).digest('hex')
    const previous = store.savedLaunch(canvas.id, key)
    const reply = { ...target, mode, acknowledged: true as const }
    if (previous) {
      if (!isDeepStrictEqual(previous.mode, mode)) {
        throw new ExternalTargetError('This requestId was used for another operation or node. Use a new requestId.')
      }
      return { ...reply, runId: previous.runId, dispatchId: previous.dispatchId, replayed: true }
    }
    try {
      const { runId, dispatchId, completion } = startRun(externalOrigin, canvas.graph, canvas.id, mode, { key, connectionId })
      // The worker owns its checkpoints and publishes run-ended on failure.
      // Only callers waiting for completion receive a rejected promise.
      void completion.catch(() => {})
      return { ...reply, runId, dispatchId, replayed: false }
    } catch (error) {
      if (error instanceof RunReadinessError) throw new ExternalTargetError(error.publicMessage)
      throw error
    }
  }

  function savedRun({ runId, dispatchId, ...target }: RunTarget, allowLatest = false) {
    const canvas = savedCanvas(target)
    const { run } = canvas
    const latest = allowLatest && runId === undefined && dispatchId === undefined
    if (!run && latest) throw new ExternalTargetError('No run is available for this canvas.')
    if (!run || run.canvasId !== canvas.id || run.projectId !== canvas.projectId ||
      (!latest && (run.id !== runId || run.dispatchId !== dispatchId))) {
      throw new ExternalTargetError('Stale run or dispatch ID. Check the latest dispatch for this canvas.')
    }
    return { canvas, run }
  }

  function followRun(target: RunTarget, allowLatest = false) {
    const { canvas } = savedRun(target, allowLatest)
    // A recovered canvas has no live worker or event history.
    return follows.get(canvas.id) ?? new RunFollow(canvas, () => ({ stopping: false, prompts: [] }))
  }

  function stopRun(target: DispatchTarget): RunAcknowledgement {
    const { canvas, run } = savedRun(target)
    if (run.status !== 'stopped') {
      if (run.status !== 'running' || runs.get(canvas.id)?.dispatchId !== run.dispatchId) {
        throw new ExternalTargetError('This dispatch is no longer running.')
      }
      stop(externalOrigin, canvas.id)
    }
    return { ...target, acknowledged: true }
  }

  function settle(canvasId: string, { controller, dispatchId, stopping, connectionId }: ActiveRun) {
    try {
      const canvas = store.canvas(canvasId)
      if (!store.isActive(canvasId, dispatchId) && !stopping) return
      const { activity } = canvas
      if (!stopping) {
        store.interrupt(canvasId, dispatchId)
        sendSettledActivity(canvas, activity)
        return sendBuildDecisions(canvas.run)
      }
      const running = new Set(canvas.progress.filter(p => p.status === 'running').map(p => p.nodeId))
      const attempts = new Set(canvas.usageAttempts?.filter(a => a.status === 'running').map(a => a.attemptId))
      const before = canvas.graph
      store.stop(canvasId, dispatchId)
      if (canvas.graph !== before) recordGraphChange(canvas, before, canvas.groups, connectionId)
      sendSettledActivity(canvas, activity)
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

  function projectChat(projectId: string) {
    return [...chats.values()].find(chat => chat.transcript.projectId === projectId)
  }
  function listPins(projectId: string) {
    return store.project(projectId).pins?.filter(pin => !pin.retired) ?? []
  }
  function updatePins(projectId: string, save: () => void) {
    const chat = projectChat(projectId)
    const before = chat && pinsFor(store.project(projectId))
    save()
    if (chat && !isDeepStrictEqual(before, pinsFor(store.project(projectId)))) chatChanged(chat)
    send('pins-changed', projectId, listPins(projectId))
  }
  function chatChanged(chat: Chat) {
    chat.revision++
    externalEvents.publish('chat-changed', chat.transcript.id)
  }
  function chatView({ transcript, revision }: Chat): ChatView {
    const { projectId, id: chatId, turns, submitted, settings } = transcript
    return {
      projectId, chatId, revision, turn: turns.length, turns, submitted, modelSettings: settings ?? null,
      ...chatUsageView(turns),
      needsInput: pendingPrompts.some(request => request.chatId === chatId),
      pins: chatPins(store.project(projectId), undefined, undefined, submitted?.context),
    }
  }
  function requireChat(projectId: string, chatId: string) {
    const chat = chats.get(chatId)
    if (!chat || chat.transcript.projectId !== projectId) throw new ExternalTargetError(targetUnavailable)
    return chat
  }
  function chatFor(chatId: string, projectId: string) {
    if (externallyClosed.has(chatId)) throw new Error('This chat is no longer open.')
    const chat = chats.get(chatId)
    if (chat ? chat.transcript.projectId !== projectId : projectChat(projectId)) {
      throw new Error('This message does not belong to the open chat.')
    }
    if (chat) return chat
    // Git review can start in a new Quick Chat before its first message.
    const { folder, modelPreferences: preferences } = store.project(projectId)
    if (!folder) throw new Error('Choose a project folder before opening Quick Chat.')
    const created: Chat = {
      transcript: { id: chatId, projectId, turns: [], settings: resolveModelSettings({ kind: 'quickChat', preferences }) },
      revision: 0,
      reviews: new Map(),
    }
    chats.set(chatId, created)
    chatChanged(created)
    return created
  }
  function chatProgress(chatId: string, event: ChatProgress) {
    // Codex can reuse the same callback across turns.
    const chat = chats.get(chatId)
    if (!chat?.active?.busy) return
    const { turns } = chat.transcript
    const index = turns.length - 1
    // Handoff steps already carry their attempt. A retained chat thread can
    // reuse the same Codex item IDs on every message.
    if ('id' in event && !event.attemptId) {
      const attemptId = activeAttempt({ chatId })
      if (attemptId) event = { ...event, attemptId, id: attemptId + ':' + event.id }
    }
    turns[index] = applyChatProgress(turns[index], event)
    chatChanged(chat)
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
  function gitCommands(input: GitTarget, scope?: GitAccess): GitCommands {
    const target = structuredClone(input)
    function gitContext(writing = false, file?: GitReviewFile) {
      // Only the renderer can start a fresh Quick Chat by opening Git.
      const source = gitSource(target, writing || !!scope)
      const access = scope && gitAccess(store, scope)
      const authorized = () => !scope || (scope.projectId === source.projectId && access!.current() &&
        ('chatId' in target ? source.current() : store.canvas(target.canvasId).graph.nodes.some(
          node => node.id === target.nodeId && !node.pending && !node.additionOf)))
      if (!authorized()) throw new ExternalTargetError(targetUnavailable)
      const projectFolder = store.projectFolder(source.projectId)
      const folder: GitWorkspace = access ? { folder: projectFolder, includeCheckout: access.includeCheckout } : projectFolder
      const edits = () => source.activity().filter(event => completedEdits(event).length)
      const activity = edits()
      const previous = file && source.review(file)
      const current = () => authorized() && source.current() && (!file || source.review(file) === previous) &&
        isDeepStrictEqual(activity, edits()) && store.projectFolder(source.projectId) === projectFolder
      const checkout: [GitWorkspace, string[]] = [folder, [...new Set(activity.flatMap(completedEdits))]]
      return { source, folder, activity, previous, current, checkout, authorized }
    }
    return {
      gitChanges: command(async () => {
        const { checkout, authorized } = gitContext()
        const repos = await gitChanges(...checkout)
        if (!authorized()) throw new ExternalTargetError(targetUnavailable)
        return repos
      }),
      gitFile: command(async request => {
        const { checkout, authorized } = gitContext()
        const result = await gitFile(...checkout, request)
        if (!authorized()) throw new ExternalTargetError(targetUnavailable)
        return result
      }),
      gitReview: command((file, action) => gitWrite(async () => {
        if (!validReviewFile(file) || !validReviewAction(action)) throw new Error('Invalid Git review request.')
        const { source, folder, activity, previous, current, authorized } = gitContext(!!action, file)
        let replaced = false
        try {
          const { review, state } = await gitReview(folder, activity, file, previous, action, current, () => { replaced = true })
          if (state) {
            try {
              if (!current()) throw new Error('The review changed. Refresh Git changes.')
              source.save(file, state)
            } catch (error) {
              const applied = replaced ? 'The working tree was updated. ' : ''
              throw new Error(applied + 'Could not save the review. ' + errorMessage(error))
            }
            if (scope && !replaced) desktopEvents.publish('git-changed', { kind: 'review', target, file, review })
          }
          if (!authorized()) throw new ExternalTargetError(targetUnavailable)
          return review
        } finally {
          // Rebuilding or saving the remaining review can fail after a rejection took effect.
          if (scope && replaced) desktopEvents.publish('git-changed', { kind: 'checkout', root: file.root, path: file.path })
        }
      })),
      gitStage: command((file, action) => {
        if (!validReviewFile(file) || !validStageAction(action)) throw new Error('Invalid Git staging request.')
        const { folder, activity, previous, current } = gitContext(true, file)
        return gitWrite(async () => {
          await gitStage(folder, activity, file, previous, action, current)
          if (scope) desktopEvents.publish('git-changed', { kind: 'checkout', root: file.root, path: file.path })
        })
      }),
      gitCommitPreview: command(async request => {
        if (!validCommitRequest(request)) throw new Error('Invalid Git commit request.')
        const { checkout, current } = gitContext()
        const preview = await gitCommitPreview(...checkout, request)
        if (!current()) throw new Error('The review changed. Refresh Git changes.')
        return preview
      }),
      gitCommit: command((request, action) => {
        if (!validCommitRequest(request) || !request.picks.length || !validCommitAction(action)) {
          throw new Error('Invalid Git commit request.')
        }
        const { checkout, current } = gitContext(true)
        return gitWrite(async () => {
          const commit = await gitCommit(...checkout, request, action, current)
          if (scope) desktopEvents.publish('git-changed', { kind: 'checkout', root: request.root })
          return commit
        })
      }),
    }
  }
  // Closing the last window must not strand an index lock.
  let gitWrites = 0
  async function gitWrite<T>(operation: () => Promise<T>) {
    gitWrites++
    try {
      return await operation()
    } finally {
      gitWrites--
      notifyIdle()
    }
  }

  function closeChat(id: string) {
    closeAfterBranch.delete(id)
    const chat = chats.get(id)
    if (!chat) return
    chats.delete(id)
    chat.active?.controller.abort()
    chatChanged(chat)
  }

  // Both surfaces admit the turn synchronously. The desktop awaits the reply
  // while an external sender can read or follow the accepted turn immediately.
  function startChat(origin: symbol, ...[chatId, projectId, message, ...options]: Parameters<Graphit['sendChat']>) {
    let [settings, mentions = [], context] = options
    checkChatId(chatId)
    checkProjectId(projectId)
    if (typeof message !== 'string' || !message.trim()) throw new ExternalTargetError('Enter a chat message.')
    if (!validModelSettings(settings)) throw new ExternalTargetError('Invalid model settings.')
    if (!validRanges(message, mentions)) throw new ExternalTargetError('Invalid chat mentions.')
    if (!validContext(context)) throw new ExternalTargetError('Invalid chat context.')
    const external = origin === externalOrigin
    const state = external ? requireChat(projectId, chatId) : chatFor(chatId, projectId)
    if (state.active?.busy) throw new ExternalTargetError('Wait for the current reply before sending another message.')
    const { transcript } = state
    if (external) {
      checkModelSelection(settings)
      checkChatSelections(store.data, store.project(projectId), mentions, context)
      // The editor keeps linked snapshots and pin exclusions across messages.
      // Only the current user message can grant live access via mentions.
      context ??= contextForMentions(transcript.submitted?.context, [])
    }
    // The desktop passes undefined to select Codex defaults. MCP uses {} for
    // that choice. Omitting the choice keeps even a removed provider selected.
    const hasSelection = external ? settings !== undefined : options.length > 0
    if (hasSelection) transcript.settings = settings
    // Keep the original ranges and detached mentions for the reconnecting editor.
    transcript.submitted = { draft: { text: message, mentions }, context }
    const startedAt = Date.now()
    transcript.turns.push({ text: message.trim(), activity: [], reply: '', status: 'waiting', startedAt })
    const chat = state.active ??= { controller: new AbortController(), busy: false }
    chat.busy = true
    chatTurns++
    chatChanged(state)
    if (external) desktopEvents.publish('chat-session', { kind: 'start', chat: transcript, project: store.project(projectId) })
    else send('chat-progress', { kind: 'timing', startedAt }, chatId)
    return { state, reply: executeChat(state, chat, transcript.submitted) }
  }

  async function executeChat(state: Chat, chat: ChatSession, submitted: NonNullable<LiveChat['submitted']>) {
    const { transcript } = state
    const { id: chatId, projectId, settings } = transcript
    const { draft: { text: message, mentions }, context } = submitted
    const end = (status: 'completed' | 'error', reply: string) => {
      if (chats.get(chatId) !== state) return
      const timing = { kind: 'timing' as const, endedAt: Date.now() }
      const index = transcript.turns.length - 1
      transcript.turns[index] = { ...applyChatProgress(transcript.turns[index], timing), status, reply }
      chatChanged(state)
      send('chat-progress', timing, chatId)
      send('chat-ended', chatId, status, reply)
    }
    const { controller } = chat
    try {
      const folder = store.projectFolder(projectId)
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
        ...chatInstruction(submitted.draft), modelSettings: settings,
      }
      const event = await runTask({
        node,
        workspace: folder, prompt, signal: controller.signal, respond,
        ...taskCheckout(projectId, folder, () => transcript.turns.at(-1)!.activity.flatMap(completedEdits)),
        chat: () => chat.session ??= createChat(folder, controller.signal, respond, {
          onProgress: onActivity,
          // Only completed exchanges belong on a replacement thread. Never replay
          // injected references, tool activity, private prompt answers or errors.
          history: () => transcript.turns.filter(item => item.status === 'completed').map(item => ({
            message: item.text, reply: item.reply,
            steering: item.activity.filter(event => event.kind === 'steer' && !event.sender).map(steeringText),
          })),
        }),
        // Bind automatic handoff steps to this message, not the lifetime of the chat.
        live: liveTurn(projectId, { chatId }, mentions), resolveProvider: boundProvider(providers.resolve),
        stepContext: () => ({ references: stepReferences(references) }),
        // Handoff steps run as nodes. Apply the same filtering to their updates and combined reply.
        onActivity: item => chat.session?.progress(item),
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
    } finally {
      // Close chat can remove the transcript before the worker has drained.
      chatTurns--
      notifyIdle()
    }
  }

  function workIdle() {
    return !runs.size && !chats.size && !chatTurns && !creating.size && !gitWrites
  }
  function isIdle() {
    return workIdle() && !updating && !mcp.hasPendingReplies()
  }
  function notifyIdle() {
    if (!closed && isIdle()) onIdle?.()
  }
  function shutdown() {
    if (closed) return
    closed = true
    mcp.close()
    clearInterval(completionTimer)
    desktopEvents.clear()
    externalEvents.clear()
    for (const id of chats.keys()) closeChat(id)
    for (const [id, run] of runs) {
      // A real app shutdown must preserve pending decisions before cancelling
      // their live requests, without recording a user Stop.
      try { settle(id, run) } catch (error) { console.error(error) }
      follows.get(id)?.publish({ kind: 'run-ended', status: store.canvas(id).run!.status })
    }
  }

  // Both entry points have IPC's value semantics. Copy before any asynchronous
  // validation or work, and never hand out an object owned by the store.
  function command<Args extends unknown[], Result>(operation: (...args: Args) => Result | Promise<Result>,
    copy: (result: Result) => Result = structuredClone) {
    return async (...args: Args): Promise<Result> => {
      library()
      const result = operation(...structuredClone(args))
      return copy(result instanceof Promise ? await result : result)
    }
  }

  // Bind the adapter's permission check outside the command's IPC arguments.
  function projectCommands(includeProject?: ProjectAccess): Pick<UserOperations, 'openProject' | 'newCanvas'> {
    return {
      openProject: command((folder, recoverProjectId) => {
        if (typeof folder !== 'string' || !isAbsolute(folder)) throw new Error('Invalid project folder.')
        if (recoverProjectId !== undefined) checkProjectId(recoverProjectId)
        return store.openProject(folder, includeProject, recoverProjectId)
      }, ({ project, canvas }) => ({ project: structuredClone(project), canvas: canvas && copyCanvas(canvas) })),
      newCanvas: command((projectId, settings, empty) => {
        checkModelSelection(settings)
        return store.newCanvasForProject(projectId, settings, includeProject, empty)
      }, copyCanvas),
    }
  }

  function proposeCanvas(includeProject?: ProjectAccess) {
    return command(async (projectId: string, input: unknown) => {
      const canvas = await store.proposeCanvasWithSelection(projectId, input, includeProject)
      send('canvas-proposed', canvas)
      return canvas
    })
  }

  function proposeFollowUp(includeProject?: ProjectAccess) {
    return command(async (projectId: string, instruction: string, evidence: ResultEvidence) => {
      checkProjectId(projectId)
      const canvas = await store.proposeFollowUpWithSelection(projectId, instruction, evidence, includeProject)
      send('canvas-proposed', canvas)
      return canvas
    })
  }

  function noteCommands(changed: Parameters<Graphit['onResultNotesChanged']>[0]):
    Pick<UserOperations, 'saveResultNotes' | 'saveChatResultNotes'> {
    return {
      saveResultNotes: command((canvasId, nodeId, output, notes, attemptId) => {
        store.saveResultNotes(canvasId, nodeId, output, notes, attemptId)
        changed({ canvasId, nodeId, attemptId }, output, notes)
      }),
      saveChatResultNotes: command((chatId, index, output, notes) => {
        checkChatId(chatId)
        const chat = chats.get(chatId)
        const turn = typeof index === 'number' && Number.isSafeInteger(index) && index >= 0
          ? chat?.transcript.turns[index] : undefined
        if (!chat || !turn || turn.status === 'waiting' || !turn.reply || turn.reply !== output) {
          throw new Error('This result has changed. Select the passage again.')
        }
        if (!validResultNotes(notes, turn.reply)) throw new Error('Invalid result annotation.')
        if (notes.length) turn.resultNotes = notes
        else delete turn.resultNotes
        chatChanged(chat)
        const attemptId = turn.usageAttempts?.at(-1)?.attemptId
        changed({ projectId: chat.transcript.projectId, chatId, turn: index + 1, attemptId }, output, notes)
      }),
    }
  }

  function checkBase(origin: symbol, canvas: CanvasDoc, base?: CanvasBase) {
    if (base && isDeepStrictEqual(canvas.graph, base.graph) &&
        isDeepStrictEqual(canvas.groups ?? [], base.groups ?? [])) return
    if (origin === desktopOrigin) desktopEvents.publish('canvas-edited', canvas, 'refresh')
    throw new Error('This canvas has changed. Review the latest canvas before trying again.')
  }

  // A graph replacement by another editor ends the old key's undo chain. Check
  // the store's immutable graph identity too, since runs can publish additions.
  type ExternalHistory = GraphHistory & Required<CanvasBase> & { connectionId: string }
  const histories = new Map<string, ExternalHistory>()
  function historyFor(canvas: CanvasDoc, connectionId: string) {
    const history = histories.get(canvas.id)
    if (history?.connectionId === connectionId && history.graph === canvas.graph) return history
  }

  function recordGraphChange(canvas: CanvasDoc, previous: Graph, groups: CanvasBase['groups'],
    connectionId?: string, step?: GraphHistory) {
    const history = histories.get(canvas.id)
    histories.delete(canvas.id)
    if (!connectionId) return
    const prior = history?.connectionId === connectionId && history.graph === previous ? history : undefined
    histories.set(canvas.id, {
      connectionId, graph: canvas.graph, groups: prior?.groups ?? groups ?? [],
      past: step?.past ?? [...(prior?.past ?? []), previous], future: step?.future ?? [],
    })
  }

  // Scoped edits derive their replacement from the store in the same turn.
  function save(graph: Graph, id: string, { groups, origin, base, connectionId, step }: {
    groups?: CanvasBase['groups']; origin?: symbol; base?: CanvasBase; connectionId?: string; step?: GraphHistory
  }) {
    checkGraph(graph)
    const canvas = store.canvas(id)
    const { graph: previous, groups: frames } = canvas
    const changed = !isDeepStrictEqual(previous, graph)
    if (runs.has(canvas.id) && changed) {
      throw new Error('Wait for this canvas to finish running before editing it.')
    }
    if (origin) {
      const replacing = changed || (groups !== undefined && !isDeepStrictEqual(frames ?? [], groups))
      if (base !== undefined || (replacing && (origin === externalOrigin || !store.isFresh(canvas)))) {
        checkBase(origin, canvas, base)
      }
    }
    const history = histories.get(id)
    store.edit(canvas.id, graph, groups)
    if (canvas.graph === previous && canvas.groups === frames) return
    if (canvas.graph !== previous) {
      recordGraphChange(canvas, previous, frames, connectionId, step)
    } else if (history?.graph === previous) {
      history.groups = updatedGroups(history, canvas)
    }
    const events = origin === desktopOrigin ? externalEvents : desktopEvents
    if (origin) events.publish('canvas-edited', canvas, canvas.graph !== previous ? 'graph' : 'groups')
  }

  function applyAgentEdit(id: string, edit: GraphEdit) {
    if (runs.has(id)) throw new Error('Wait for this canvas to finish running before editing it.')
    return applyGraphEdit(id, edit, send)
  }

  function applyGraphEdit(id: string, edit: GraphEdit, publish: Observer, connectionId?: string) {
    const canvas = store.canvas(id)
    const { graph, groups } = canvas
    if (runs.has(id) && edit.kind === 'clean') {
      throw new Error('Wait for this canvas to finish running before editing it.')
    }
    const { graph: next, groups: frames, ...result } = editGraph(graph, groups ?? [], edit)
    save(next, id, { groups: frames, connectionId })
    const saved = canvas.graph
    if (saved !== graph) publish('canvas-edited', canvas, 'graph')
    else if (canvas.groups !== groups) publish('canvas-edited', canvas, 'groups')
    return { graph: saved, result }
  }

  function draftCommand<Arg, Result>(
    operation: (graph: Graph, id: string, input: Arg, base?: CanvasBase) => Result | Promise<Result>,
  ) {
    return (graph: Graph, id: string, input: Arg, base = copies.get(graph)) =>
      command((draft: Graph, value: Arg, expected?: CanvasBase) => {
        const result = operation(draft, id, value, expected)
        // Save and dispatch commit synchronously. Remember only this write,
        // even if the worker or another client edits before the reply.
        remember(graph, { graph: draft, groups: store.canvas(id).groups })
        return result
      })(graph, input, base)
  }

  function canvasCommands(external: boolean): Pick<Graphit, 'save' | 'setCanvasGroups' | 'reviewCanvas' | 'run'> {
    const origin = () => external ? externalOrigin : desktopOrigin
    return {
      save: draftCommand((graph, id, groups, base) => save(graph, id, { groups, origin: origin(), base })),
      run: draftCommand((graph, id, mode, base) => startRun(origin(), graph, id, mode, undefined, base).completion),
      setCanvasGroups: command((id, groups, base) => save(store.canvas(id).graph, id, { groups, origin: origin(), base })),
      reviewCanvas: command((id, decision, nodeId, base) => {
        const canvas = store.canvas(id)
        if (runs.has(canvas.id)) throw new Error('Wait for this canvas to finish running before editing it.')
        if (base !== undefined) checkBase(origin(), canvas, base)
        const history = histories.get(id)
        const before = canvas.graph
        store.reviewCanvas(canvas.id, decision, nodeId)
        if (history?.graph === before) {
          histories.set(id, { ...history, graph: canvas.graph, ...reviewedHistory(history, canvas) })
        }
        send('canvas-edited', canvas, 'review')
        return canvas
      }, copyCanvas),
    }
  }

  // Validate new choices without fetching a catalog or unlocking credentials.
  // Existing graphs can still contain unavailable or legacy providers.
  function checkModelSelection(settings?: ModelSettings) {
    if (!validModelSettings(settings) || (settings?.provider && !settings.model)) {
      throw new Error('Invalid model settings.')
    }
    if (!settings?.provider || !isManagedProvider(settings.provider)) return
    if (!providers.list().some(item => item.id === settings.provider)) throw new Error('Provider unavailable.')
    if (settings.effort || settings.serviceTier || settings.cyberAccessProgram) {
      throw new Error('This provider only supports selecting a model.')
    }
  }

  function settingsChanged(change: SettingsChange) {
    desktopEvents.publish('settings-changed', change)
  }

  // One offer and one operation per profile. Only main receives the verified
  // path. A second check must never remove an installer being opened by setup.
  let updateState: UpdateState | undefined = updates && { currentVersion: updates.currentVersion, checked: false }
  let updating = false
  function publishUpdate(state: UpdateState) {
    updateState = state
    settingsChanged({ kind: 'updates', state })
  }
  async function update<T>(action: (backend: NonNullable<typeof updates>, state: UpdateState) => Promise<T>) {
    library()
    if (!updates || !updateState) throw new ExternalTargetError('Updates are unavailable on this desktop.')
    if (updating) throw new ExternalTargetError('An update operation is already in progress.')
    updating = true
    try {
      return await action(updates, updateState)
    } finally {
      updating = false
      notifyIdle()
    }
  }
  function checkForUpdates() {
    return update(async backend => {
      const initial = { currentVersion: backend.currentVersion, checked: false }
      publishUpdate({ ...initial, operation: 'checking' })
      try {
        const { availableVersion } = await backend.check()
        const state = { ...initial, checked: true, ...(availableVersion && { availableVersion }) }
        publishUpdate(state)
        return { ...state }
      } catch (error) {
        publishUpdate(initial)
        throw error
      }
    })
  }
  function installUpdate(version: string, request?: AbortSignal) {
    return update(async (backend, state) => {
      if (typeof version !== 'string' || !version || version !== state.availableVersion) {
        throw new ExternalTargetError('Check for updates and use the available version.')
      }
      const origin = desktopOrigin
      function ensureReady() {
        if (closed || origin !== desktopOrigin || request?.aborted) throw new ExternalTargetError('Update request expired.')
        if (!workIdle()) throw new ExternalTargetError('Close all Quick Chats and wait for runs and other work to finish before updating.')
      }
      ensureReady()
      publishUpdate({ ...state, operation: 'confirming' })
      let restore: UpdateState | undefined = state
      try {
        if (!await backend.confirm(version, !!request)) return { version, launched: false }
        ensureReady()
        publishUpdate({ ...state, operation: 'downloading' })
        // A changed release invalidates the backend's offer. Never leave a
        // stale Update action available after a failed download.
        restore = { currentVersion: state.currentVersion, checked: false }
        const installer = await backend.download(version)
        restore = state
        ensureReady()
        // Block new commands before yielding to spawn. Keep the lock until
        // both the desktop acknowledgement and pending HTTP replies drain.
        publishUpdate({ ...state, operation: 'launching' })
        await backend.launch(installer, version, !!request)
        restore = undefined
        return { version, launched: true }
      } finally {
        if (restore) publishUpdate(restore)
      }
    })
  }

  function settingsCommands(changed?: typeof settingsChanged):
    Pick<UserOperations, 'setModelPreference' | 'setAutoCompleteDays' | 'saveProvider' | 'deleteProvider'> {
    return {
      setModelPreference: command((projectId, scope, settings) => {
        checkModelSelection(settings)
        const saved = store.setModelPreference(projectId, scope, settings)
        changed?.({ kind: 'preference', projectId, scope, settings: saved[scope] })
        return saved
      }),
      setAutoCompleteDays: command(days => {
        store.setAutoCompleteDays(days)
        completeInactiveCanvases()
        changed?.({ kind: 'autoComplete', days })
      }),
      saveProvider: command(input => {
        const saved = providers.save(input)
        changed?.({ kind: 'providers', providers: saved })
        return saved
      }),
      deleteProvider: command(id => {
        const remaining = providers.delete(id)
        store.forgetProviderModelPreferences(id)
        changed?.({ kind: 'providers', providers: remaining, removed: id })
        return remaining
      }),
    }
  }

  function openModelChat(chatId: string, projectId: string) {
    const chat = chats.get(chatId)
    if (!chat || chat.transcript.projectId !== projectId) throw new Error('This chat is no longer open.')
    return chat
  }

  function setChatModel(chat: Chat, settings?: ModelSettings) {
    if (chat.active?.busy) throw new Error('Wait for the current reply before changing the model.')
    checkModelSelection(settings)
    chat.transcript.settings = settings
    chatChanged(chat)
  }

  function modelSource(input: ModelSettingsTarget) {
    const target = parseExternalTarget(input)
    const preferences = store.project(target.projectId).modelPreferences
    if ('chatId' in target) return { chat: openModelChat(target.chatId, target.projectId), preferences }
    if (!('canvasId' in target)) throw new Error('Choose a canvas, node or chat.')
    const canvas = store.canvas(target.canvasId)
    if (canvas.projectId !== target.projectId) throw new Error('Unknown canvas.')
    const node = 'nodeId' in target ? canvas.graph.nodes.find(item => item.id === target.nodeId) : undefined
    if ('nodeId' in target && !node) throw new Error('Unknown node.')
    return { canvas, node, preferences }
  }

  function getModelSettings(target: ModelSettingsTarget): ModelSelection {
    const { chat, canvas, node, preferences } = modelSource(target)
    if (chat) {
      const settings = chat.transcript.settings ?? null
      return { modelSettings: settings, effective: settings }
    }
    const { graph } = canvas
    if (!node) {
      const settings = resolveModelSettings({ kind: 'canvas', graph }) ?? null
      return { modelSettings: settings, effective: settings }
    }
    return {
      modelSettings: node.inheritedModelSettings === undefined ? node.modelSettings ?? null : null,
      effective: resolveModelSettings({ kind: 'node', graph, node, preferences }) ?? null,
    }
  }

  function setModelSettings(target: ModelSettingsTarget, settings?: ModelSettings, connectionId?: string) {
    const { chat, canvas, node, preferences } = modelSource(target)
    if (chat) {
      // Reset snapshots today's project default. Future preference changes
      // leave the live chat's selection alone.
      const next = resolveModelSettings({ kind: 'quickChat', settings, preferences })
      setChatModel(chat, next)
      settingsChanged({ kind: 'model', target, settings: next })
    } else {
      if (runs.has(canvas.id)) throw new Error('Wait for this canvas to finish running before editing it.')
      if (node?.pending || node?.additionOf !== undefined) throw new Error('This node cannot be edited.')
      checkModelSelection(settings)
      const { graph } = canvas
      const next = node ? { ...graph, nodes: graph.nodes.map(item => item === node ? chooseModel(item, settings) : item) }
        : chooseCanvasModel(graph, settings)
      save(next, canvas.id, { connectionId })
      if (graph !== canvas.graph) settingsChanged({ kind: 'model', target, settings, lastInteractedAt: canvas.lastInteractedAt })
    }
    return getModelSettings(target)
  }

  function experimentCommands(scope?: GitAccess): ExperimentCommands {
    return {
      compareExperiments: command(id => compareExperiments(store, chats, id, scope)),
      adoptExperiments: command((id, request) => gitWrite(async () => {
        const review = await adoptExperiments(store, id, request, scope)
        if (scope && review.applied) {
          desktopEvents.publish('git-changed', { kind: 'checkout', root: store.project(id).experiment!.checkout.root })
        }
        return review
      })),
      branchBases: command((origin, output) => resultBranch(store, chats, origin, output, scope).bases()),
      branchResult: command(async (target, output, base, branch, instruction) => {
        const { origin, create } = resultBranch(store, chats, target, output, scope)
        creating.add(origin)
        try {
          const { project, canvas } = await create(join(userData, 'worktrees'), base, branch, instruction)
          send('canvas-proposed', canvas, project)
          return { project, canvas }
        } finally {
          creating.delete(origin)
          if ('chatId' in origin && closeAfterBranch.has(origin.chatId) && !branchingChat(origin.chatId)) closeChat(origin.chatId)
          notifyIdle()
        }
      }),
    }
  }

  const shared: Omit<UserOperations, 'snapshot' | 'subscribe' | 'stop' | 'setChatModelSettings' | ScopedCommands> = {
    load: async () => readCopy(load()),
    getUpdateStatus: command(() => {
      if (!updateState) throw new ExternalTargetError('Updates are unavailable on this desktop.')
      return updateState
    }),
    checkForUpdates,
    installUpdate: version => installUpdate(version),
    ...canvasCommands(false),
    ...projectCommands(),
    ...settingsCommands(),
    projectRules: command(projectId => {
      checkProjectId(projectId)
      return projectRules(store.projectFolder(projectId), sourceRoot)
    }),
    listPins: command(listPins),
    pinResult: command((projectId, origin, output, draft) =>
      updatePins(projectId, () => pinResult(store, projectId, origin, output, draft))),
    changePin: command((projectId, id, revision, draft) =>
      updatePins(projectId, () => store.changePin(projectId, id, revision, draft))),
    ...noteCommands((...args) => externalEvents.publish('result-notes-changed', ...args)),
    proposeFollowUp: async (...args) => { await proposeFollowUp()(...args) },
    openResultSource: command((projectId, target) => {
      checkProjectId(projectId)
      return openResultSource(store.projectFolder(projectId), target, openWeb)
    }),
    openResultPreview: command((projectId, target) => {
      checkProjectId(projectId)
      return previews.open(store.projectFolder(projectId), target, { mode: 'thumbnail' })
    }),
    openBrowserPreview: command((projectId, source, html) => {
      checkProjectId(projectId)
      return previews.open(store.projectFolder(projectId), source, { html })
    }),
    closeBrowserPreview: command(url => previews.close(url)),
    setTabs: command((tabs, activeId, pinnedTabs) => store.setTabs(tabs, activeId, pinnedTabs)),
    setCanvasCompleted: command((id, completed) => {
      const canvas = store.setCanvasCompleted(id, completed)
      if (canvas) send('canvas-completion', [canvas.id], completed, completed ? undefined : canvas.lastInteractedAt)
    }),
    interact: command(id => store.interact(id)),
    listProviders: command(() => providers.list()),
    codexStatus: command(() => codexStatus()),
    listModels: command((projectId, provider) => {
      if (projectId !== undefined) checkProjectId(projectId)
      const folder = projectId === undefined ? undefined : store.projectFolder(projectId)
      if (provider !== undefined && (typeof provider !== 'string' || !provider.trim())) throw new Error('Invalid provider.')
      return modelCatalog(folder, provider)
    }),
    // An unsent draft also needs the desktop to stay alive. Only its owner
    // is registered here, keeping the draft entirely in the renderer.
    openChat: command((chatId, projectId) => {
      checkChatId(chatId)
      checkProjectId(projectId)
      chatFor(chatId, projectId)
    }),
    closeChat: command(id => {
      checkChatId(id)
      closeChat(id)
      notifyIdle()
    }),
    steer: command((steerId, message, mentions) => sendSteer(steerId, message, mentions)),
    sendChat: command((...args) => startChat(desktopOrigin, ...args).reply),
  }

  const desktopExperiments = experimentCommands()
  const desktop: DesktopApplication = {
    ...shared,
    ...desktopExperiments,
    branchResult: async (...args) => { await desktopExperiments.branchResult(...args) },
    gitChanges: target => gitCommands(target).gitChanges(),
    gitFile: (target, request) => gitCommands(target).gitFile(request),
    gitReview: (target, file, action) => gitCommands(target).gitReview(file, action),
    gitStage: (target, file, action) => gitCommands(target).gitStage(file, action),
    gitCommitPreview: (target, request) => gitCommands(target).gitCommitPreview(request),
    gitCommit: (target, request, action) => gitCommands(target).gitCommit(request, action),
    setChatModelSettings: command((chatId, projectId, settings) => setChatModel(openModelChat(chatId, projectId), settings)),
    snapshot: () => snapshot(load()),
    subscribe: desktopEvents.subscribe,
    stop: command(id => stop(desktopOrigin, id)),
    answerPrompt: command((...args) => promptReply(prompts.answer(...args))),
    mcpServerStatus: command(() => mcp.status()),
    createMcpKey: command(projectIds => mcp.create(projectIds, store.data.projects)),
    revokeMcpKey: command(id => {
      mcp.revoke(id)
      for (const run of runs.values()) if (run.connectionId === id) delete run.connectionId
      for (const [canvasId, history] of histories) if (history.connectionId === id) histories.delete(canvasId)
    }),
  }
  const external: ExternalApplication = {
    ...shared,
    installUpdate,
    ...canvasCommands(true),
    experimentsFor({ projectId, includeProject, allProjects }) {
      if (!includeProject(projectId)) throw new ExternalTargetError(targetUnavailable)
      const scope = { projectId, includeProject, allProjects }
      const commands = experimentCommands(scope)
      return {
        branchBases: commands.branchBases,
        branchResult: commands.branchResult,
        experimentGroups: command(() => listExperimentGroups(store, scope)),
        compareExperiments: () => commands.compareExperiments(projectId),
        adoptExperiments: request => commands.adoptExperiments(projectId, request),
      }
    },
    gitFor(target, includeProject, allProjects) {
      const { projectId } = target
      if (!includeProject(projectId)) throw new ExternalTargetError(targetUnavailable)
      resolveExternalTarget(currentSession(library().data), target)
      const selection = 'chatId' in target ? target : { canvasId: target.canvasId, nodeId: target.nodeId }
      return gitCommands(selection, { projectId, includeProject, allProjects })
    },
    ...settingsCommands(settingsChanged),
    ...noteCommands((...args) => desktopEvents.publish('result-notes-changed', ...args)),
    openQuickChat: command(projectId => {
      checkProjectId(projectId)
      const projects = store.data.projects.filter(project => project.id === projectId)
      if (projects.length !== 1) throw new ExternalTargetError(targetUnavailable)
      const chat = projectChat(projectId) ?? chatFor(randomUUID(), projectId)
      desktopEvents.publish('chat-session', { kind: 'open', chat: chat.transcript, project: projects[0] })
      return chatView(chat)
    }),
    getQuickChat(projectId, chatId) {
      library()
      return structuredClone(chatView(requireChat(projectId, chatId)))
    },
    startQuickChat: command((...args) => {
      const { state, reply } = startChat(externalOrigin, ...args)
      // Provider failures are part of the accepted turn, including on reconnect.
      void reply.catch(() => {})
      return chatView(state)
    }),
    closeQuickChat: command((projectId, chatId) => {
      requireChat(projectId, chatId)
      externallyClosed.add(chatId)
      closeChat(chatId)
      desktopEvents.publish('chat-session', { kind: 'close', chatId })
      notifyIdle()
    }),
    getModelSettings: command(getModelSettings),
    setModelSettings: command(setModelSettings),
    async openProject(folder, includeProject, recoverProjectId) {
      const result = await projectCommands(includeProject).openProject(folder, recoverProjectId)
      desktopEvents.publish('project-opened', result)
      return result
    },
    async newCanvas(projectId, settings, includeProject, empty) {
      const canvas = await projectCommands(includeProject).newCanvas(projectId, settings, empty)
      desktopEvents.publish('canvas-proposed', canvas, store.project(canvas.projectId))
      return canvas
    },
    proposeCanvas: (id, input, includeProject) => proposeCanvas(includeProject)(id, input),
    proposeResultFollowUp: (id, instruction, evidence, includeProject) => proposeFollowUp(includeProject)(id, instruction, evidence),
    resultPreview: command(async (projectId, source, html) => {
      checkProjectId(projectId)
      const folder = store.projectFolder(projectId)
      const content = html === undefined ? await openResultPreview(folder, source) : inlinePreview(html)
      return previewSnapshot(source, content)
    }),
    graphHistory: (id, connectionId) => {
      const history = !runs.has(id) && historyFor(store.canvas(id), connectionId)
      return { canUndo: !!(history && history.past.length), canRedo: !!(history && history.future.length) }
    },
    travelGraph: command((id, connectionId, direction) => {
      const canvas = store.canvas(id)
      const history = historyFor(canvas, connectionId)
      const step = history && historyStep(history, direction === 'undo')
      if (!step || runs.has(id)) throw new ExternalTargetError('Cannot ' + direction + '. Refresh graphit_get_canvas.')
      save(step.graph, id, { groups: history.groups, connectionId, step })
      desktopEvents.publish('canvas-edited', canvas, 'graph')
    }),
    editGraph: command((id, edit, connectionId) => applyGraphEdit(id, edit, desktopEvents.publish, connectionId).result),
    getNodeInputs: command((id, nodeId) => {
      const canvas = store.canvas(id)
      return readNodeInputs(canvas, nodeId, store.project(canvas.projectId))
    }),
    setNodeInputs: command((id, nodeId, patch, connectionId) => {
      const canvas = store.canvas(id)
      if (runs.has(canvas.id)) throw new Error('Wait for this canvas to finish running before editing it.')
      const { graph } = canvas
      const project = store.project(canvas.projectId)
      save(editNodeInputs(canvas, nodeId, patch, project, store.data.canvases), canvas.id, { connectionId })
      if (canvas.graph !== graph) desktopEvents.publish('canvas-edited', canvas, 'graph')
      return readNodeInputs(canvas, nodeId, project)
    }),
    renameCanvas: command((id, title, connectionId) => {
      const canvas = store.canvas(id)
      if (canvas.graph.title === title) return
      save({ ...canvas.graph, title }, id, { connectionId })
      desktopEvents.publish('canvas-renamed', canvas.id, title, canvas.lastInteractedAt)
    }),
    // Inspection never runs a desktop reconnect or inactivity sweep.
    snapshot: () => snapshot(library().data),
    subscribe: externalEvents.subscribe,
    stop: command(id => stop(externalOrigin, id)),
    planRun,
    launchRun: command(launchRun),
    stopRun: command(stopRun),
    getRun: target => followRun(target, true).read(),
    getActivity: ({ nodeId, ...target }) => structuredClone(activityView(savedCanvas(target), nodeId)),
    waitRun: async (target, options) => followRun(target).wait(options),
    getLiveTurn: target => structuredClone(getLiveTurn(target)),
    steerLive: command((target, steerId, message, mentions, connectionId) => {
      if (typeof connectionId !== 'string' || !connectionId.trim() || !steerId || getLiveTurn(target).steerId !== steerId) {
        throw new ExternalTargetError('This turn is no longer accepting guidance. Refresh the live turn.')
      }
      return sendSteer(steerId, message, mentions, connectionId)
    }),
    answerLiveQuestion: command((target, id, attemptId, answer, pins) => {
      const request = getLiveTurn(target).requests.find(item => item.id === id && item.attemptId === attemptId)
      if (!request) throw new ExternalTargetError('This question is no longer active. Refresh the live turn.')
      if (request.kind !== 'input' || !request.prompt) throw new ExternalTargetError('This request must be answered in Graphit.')
      promptReply(prompts.answerQuestion(id, attemptId, answer, pins))
    }),
    answerQuestion: command((...args) => promptReply(prompts.answerQuestion(...args))),
  }
  function startMcpServer() {
    if (closed) throw new Error('Graphit has shut down.')
    return mcp.start(external)
  }
  return { desktop, external, startMcpServer, workspaceFolder, attachDesktop, detachDesktop, isIdle, shutdown }
}
