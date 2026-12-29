import type { ChildNeed } from './child-needs'
import type { CodexAnswer, CodexPrompt } from './codex-request'
import type { UpdateStatus } from './github-updates'
import type {
  GitCommitAction, GitCommitPreview, GitCommitRequest, GitFileRequest, GitRepository, GitReview, GitReviewAction,
  GitReviewFile, GitStageAction, GitTarget, GitUpdate,
} from './git-types'
import type { ContextLinks } from './node-context'
import type { PinDraft, PinKind, PinOrigin, PinScope, ProjectPin } from './project-pins'
import type { ResultEvidence, ResultNote } from './result-evidence'
import type { RunState } from './run-state'

export type Addition = { title: string; description: string }
export type Mention = { id: string; nodeId?: string; start: number; end: number }
export const cyberAccessPrograms = ['standard', 'daybreakBlue', 'daybreakRed'] as const
export type ModelSettings = {
  provider?: string
  model?: string
  effort?: string
  serviceTier?: string
  cyberAccessProgram?: typeof cyberAccessPrograms[number]
}
export function validModelSettings(value: unknown): value is ModelSettings | undefined {
  if (value === undefined) return true
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
  return Object.entries(value).every(([key, setting]) => {
    if (key === 'cyberAccessProgram') return setting === undefined || cyberAccessPrograms.includes(setting)
    return (key === 'provider' || key === 'model' || key === 'effort' || key === 'serviceTier') &&
      (setting === undefined || (typeof setting === 'string' && !!setting.trim()))
  })
}
export type ModelPreferences = {
  lastCanvas?: ModelSettings
  agentNode?: ModelSettings
  quickChat?: ModelSettings
}
export type ModelPreferenceScope = keyof ModelPreferences
export function validModelPreferenceScope(value: unknown): value is ModelPreferenceScope {
  return value === 'lastCanvas' || value === 'agentNode' || value === 'quickChat'
}
export function validModelPreferences(value: unknown): value is ModelPreferences | undefined {
  if (value === undefined) return true
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
  return Object.entries(value).every(([scope, settings]) =>
    validModelPreferenceScope(scope) && validModelSettings(settings) && (!settings?.provider || !!settings.model))
}
export type ModelOption = {
  model: string
  displayName: string
  efforts: string[]
  defaultEffort?: string
  serviceTiers: { id: string; name: string }[]
  defaultServiceTier?: string
  cyber: NonNullable<ModelSettings['cyberAccessProgram']>[]
}
export type ModelCatalog = { defaults: ModelSettings; models: ModelOption[] }
export function isManagedProvider(id: string) {
  return /^graphit_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)
}
export type CodexStatus = { installed: boolean; version?: string; signedIn?: boolean }
export type McpAuthorizationKey = { id: string; projectIds: 'all' | string[] }
export type McpServerStatus = { urls: string[]; error?: string; keys: McpAuthorizationKey[] }
export type Provider = {
  id: string
  name: string
  baseUrl: string
  model?: string // Legacy default for existing canvases.
  hasApiKey: boolean
  headerNames: string[]
}
export type ProviderInput = {
  id?: string
  name: string
  baseUrl: string
  apiKey?: string
  headers?: { name: string; value?: string }[]
}
export type ModelSettingsTarget =
  | { projectId: string; canvasId: string; nodeId?: string }
  | { projectId: string; chatId: string }
export type UpdateState = UpdateStatus & {
  checked: boolean
  operation?: 'checking' | 'confirming' | 'downloading' | 'launching'
}
export type SettingsChange =
  | { kind: 'updates'; state: UpdateState }
  | { kind: 'model'; target: ModelSettingsTarget; settings?: ModelSettings; lastInteractedAt?: number }
  | { kind: 'preference'; projectId: string; scope: ModelPreferenceScope; settings?: ModelSettings }
  | { kind: 'providers'; providers: Provider[]; removed?: string }
  | { kind: 'autoComplete'; days?: number }
export type Step = {
  id: string
  title: string
  instruction: string
  needs?: ChildNeed[]
  resultEvidence?: ResultEvidence
  agentCreated?: true
  modelSettings?: ModelSettings
  // Null only in older saves that inherited the Codex default.
  inheritedModelSettings?: ModelSettings | null
  mentions?: { title?: Mention[]; instruction?: Mention[] }
  context?: ContextLinks
  x: number
  y: number
  additionOf?: string
  pending?: true
  rejected?: true
}
export type Edge = { source: string; target: string }
export type Graph = { title: string; nodes: Step[]; edges: Edge[]; startId?: string; modelSettings?: ModelSettings }

export function hasPending(graph: Graph) {
  return graph.nodes.some(node => node.pending)
}

export function additionKey(title: string, description: string) {
  return JSON.stringify([title, description].map(text => text.trim().replace(/\s+/g, ' ').toLowerCase()))
}

export type SteerTarget = { chatId: string } | { canvasId: string; nodeId: string }
export type ChoicePin = { fieldIndex: number; kind: PinKind; scope: PinScope }
export type PromptRequest = { id: number; attemptId: string; prompt: CodexPrompt } & (
  { canvasId: string; nodeId: string; chatId?: never } | { chatId: string; canvasId?: never; nodeId?: never }
)
export type WorkHandoff = {
  summary: string
  output?: string
  additions?: Addition[]
  developerSteering?: string[]
  steps: {
    focus: string
    status: 'pending' | Progress['status']
    attemptId?: string
    output?: string
    additions?: Addition[]
  }[]
}
export type Progress = Timing & {
  nodeId: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  output?: string
  resultRevisions?: { root: string; head: string }[]
  resultNotes?: ResultNote[]
  additions?: Addition[]
  handoff?: WorkHandoff
}

export type TokenCounts = {
  inputTokens?: number
  cachedInputTokens?: number
  outputTokens?: number
}
export type ModelUsage = TokenCounts & { model?: string }
export type UsageSnapshot = ModelUsage & {
  provider?: string
  // After a reroute, these deltas partition the attempt totals above.
  modelUsage?: ModelUsage[]
}
export type UsageAttempt = UsageSnapshot & Timing & {
  attemptId: string
  nodeId: string
  stepIndex?: number
  status: Progress['status']
}

export function updateUsage(attempts: UsageAttempt[] = [], event: UsageAttempt) {
  const index = attempts.findIndex(a => a.attemptId === event.attemptId)
  if (index < 0) return [...attempts, event]
  const next = attempts.slice()
  next[index] = { ...attempts[index], ...event }
  return next
}

export function interruptedUsage(attempts?: UsageAttempt[], endedAt?: number) {
  return attempts?.map<UsageAttempt>(a => a.status === 'running' ? {
    ...a, status: 'stopped', ...(a.startedAt !== undefined && endedAt !== undefined && { endedAt }),
  } : a)
}

// Unix milliseconds. Older records may have no observed start or end.
export type Timing = { startedAt?: number; endedAt?: number }
export type SubagentState = 'running' | 'waiting' | 'blocked' | 'completed' | 'failed' | 'stopped'
export type Subagent = {
  // Generated per worker in the parent turn. Display names can repeat.
  id: string
  name: string
  state: SubagentState
  streaming?: boolean
  // The lifecycle row holds the current state and timing. Other rows are snapshots.
  lifecycle?: true
}
export type Activity = Timing & {
  nodeId: string
  id: string
  attemptId?: string
  subagent?: Subagent
  kind: 'commentary' | 'tool' | 'steer' | 'prompt-reply'
  text: string
  // Peer advice has a sender. External user guidance has a connection ID.
  sender?: string
  connectionId?: string
  status?: 'running' | 'completed' | 'failed'
  editedPaths?: string[]
  gitEvidence?: import('./git-evidence').GitEvidence[]
}
export type ChatProgress = Omit<Activity, 'nodeId'> | { kind: 'answer'; text: string }
  | { kind: 'usage'; attempt: UsageAttempt }
  | ({ kind: 'timing' } & Timing)
export type ChatSessionEvent =
  | { kind: 'open' | 'start'; chat: import('./background').LiveChat; project: Project }
  | { kind: 'close'; chatId: string }
export type RunMode = 'run' | 'resume' | { retry: string }
export type ResultOrigin = ({ canvasId: string; nodeId: string } | { chatId: string; projectId: string; turn: number }) & {
  attemptId?: string
}
export function validResultOrigin(value: unknown): value is ResultOrigin {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
  const fields = value as Record<string, unknown>
  const id = (key: string) => typeof fields[key] === 'string' && !!fields[key].trim()
  if (fields.attemptId !== undefined && !id('attemptId')) return false
  if ('chatId' in fields) {
    return Object.keys(fields).every(key => ['chatId', 'projectId', 'turn', 'attemptId'].includes(key)) &&
      id('chatId') && id('projectId') && typeof fields.turn === 'number' && Number.isSafeInteger(fields.turn) && fields.turn > 0
  }
  return Object.keys(fields).every(key => ['canvasId', 'nodeId', 'attemptId'].includes(key)) && id('canvasId') && id('nodeId')
}
export type BranchBase = { repo: GitRepository; revision: string | null; recorded: boolean }
export type Experiment = { checkout: import('./git-worktree').WorktreeCheckout; origin: ResultOrigin; projectId: string }

export function sameExperimentGroup(anchor: Experiment, experiment?: Experiment): experiment is Experiment {
  return experiment?.projectId === anchor.projectId && experiment.checkout.root === anchor.checkout.root
}

export type ExperimentGroup = { anchorId: string; experiment: Experiment }

export function experimentGroups(projects: Project[], projectId: string) {
  const groups: ExperimentGroup[] = []
  for (const { id, experiment } of projects) {
    if (!experiment) continue
    if (id === projectId) groups.unshift({ anchorId: id, experiment })
    else if (experiment.projectId === projectId && !groups.some(group => sameExperimentGroup(group.experiment, experiment))) {
      groups.push({ anchorId: id, experiment })
    }
  }
  return groups
}

export type Project = {
  id: string
  folder: string
  pins?: ProjectPin[]
  experiment?: Experiment
  modelPreferences?: ModelPreferences
}
export type CanvasGroupState = { id: string; ids: string[]; collapsed: boolean }
export type CanvasBase = { graph: Graph; groups?: CanvasGroupState[] }
export type CanvasDoc = {
  id: string
  projectId: string
  lastInteractedAt?: number
  completed?: boolean
  graph: Graph
  groups?: CanvasGroupState[]
  run?: RunState
  progress: Progress[]
  usageAttempts?: UsageAttempt[]
  activity: Activity[]
  gitReviews?: { nodeId: string; key: string; state: import('./git-review').GitReviewState }[]
}
export type OpenedProject = { project: Project; canvas: CanvasDoc | null }
export type Library = {
  projects: Project[]
  canvases: CanvasDoc[]
  tabs: string[]
  activeId: string
  pinnedTabs?: string[]
  autoCompleteDays?: number
  lastCanvasProjectId?: string
}

// Frames share the canvas node namespace. Only a surviving group can claim
// members, and a task can belong to just one frame.
export function normalizeCanvasGroups(graph: Graph, groups: unknown): CanvasGroupState[] {
  if (!Array.isArray(groups) || !groups.length) return []
  const nodes = new Set(graph.nodes.map(node => node.id))
  const frames = new Set<string>()
  const claimed = new Set<string>()
  const result: CanvasGroupState[] = []
  for (const group of groups) {
    if (typeof group?.id !== 'string' || !group.id.trim() || nodes.has(group.id) ||
      frames.has(group.id) || !Array.isArray(group.ids)) continue
    const ids = new Set<string>()
    for (const id of group.ids) if (nodes.has(id) && !claimed.has(id)) ids.add(id)
    if (ids.size < 2) continue
    result.push({ id: group.id, ids: [...ids], collapsed: group.collapsed === true })
    frames.add(group.id)
    for (const id of ids) claimed.add(id)
  }
  return result
}

// The first update establishes the local dispatch. Later ones need only its decisions.
export type BuildPublication = RunState | Pick<RunState, 'canvasId' | 'dispatchId' | 'status' | 'buildDecisions'>

export function buildDecisionsFor(canvas: CanvasDoc, nodeId: string) {
  return canvas.run?.buildDecisions?.filter(d => d.childId === nodeId || d.need.producerIds.includes(nodeId)) ?? []
}

export function projectName({ folder, experiment }: Project, canvasTitle?: string) {
  if (experiment && experiment.checkout.branch !== canvasTitle) return experiment.checkout.branch
  return folder.split(/[\\/]/).pop() || folder || 'Choose folder'
}

export function canvasName(doc: CanvasDoc, docs: CanvasDoc[]) {
  if (doc.graph.title.trim()) return doc.graph.title.trim()
  const blank = docs.filter(other => other.projectId === doc.projectId && !other.graph.title.trim())
  const index = blank.indexOf(doc)
  return index > 0 ? 'Untitled canvas ' + (index + 1) : 'Untitled canvas'
}

export interface Graphit {
  load(): Promise<Library>
  connect?(): Promise<import('./background').DesktopSession>
  connected?(): Promise<void>
  copyText(text: string): Promise<void>
  chooseWorkspace(recoverProjectId?: string): Promise<OpenedProject | null>
  onProjectOpened(callback: (opened: OpenedProject) => void): () => void
  newCanvas(projectId: string, modelSettings?: ModelSettings, empty?: boolean): Promise<CanvasDoc>
  setModelPreference(projectId: string, scope: ModelPreferenceScope, settings?: ModelSettings): Promise<ModelPreferences>
  setChatModelSettings(chatId: string, projectId: string, settings?: ModelSettings): Promise<void>
  onSettingsChanged(callback: (change: SettingsChange) => void): () => void
  gitChanges(target: GitTarget): Promise<GitRepository[]>
  onGitChanged(callback: (update: GitUpdate) => void): () => void
  gitFile(target: GitTarget, request: GitFileRequest): Promise<string>
  gitReview(target: GitTarget, file: GitReviewFile, action?: GitReviewAction): Promise<GitReview>
  gitStage(target: GitTarget, file: GitReviewFile, action: GitStageAction): Promise<void>
  gitCommitPreview(target: GitTarget, request: GitCommitRequest): Promise<GitCommitPreview>
  gitCommit(target: GitTarget, request: GitCommitRequest, action: GitCommitAction): Promise<string>
  branchBases(origin: ResultOrigin, output: string): Promise<BranchBase[]>
  branchResult(origin: ResultOrigin, output: string, base: BranchBase, branch: string, instruction: string): Promise<void>
  compareExperiments(anchorId: string): Promise<import('./comparison').Comparison>
  adoptExperiments(anchorId: string, request: import('./git-compare').Adoption): Promise<import('./git-compare').AdoptionReview>
  projectRules(projectId: string): Promise<{ path: string; text: string }[]>
  listPins(projectId: string): Promise<ProjectPin[]>
  onPinsChanged(callback: (projectId: string, pins: ProjectPin[]) => void): () => void
  pinResult(projectId: string, origin: PinOrigin, output: string, draft: PinDraft): Promise<void>
  changePin(projectId: string, id: string, revision: number, draft: PinDraft | null): Promise<void>
  saveResultNotes(canvasId: string, nodeId: string, output: string, notes: ResultNote[], attemptId?: string): Promise<void>
  onResultNotesChanged(callback: (origin: ResultOrigin, output: string, notes: ResultNote[]) => void): () => void
  proposeFollowUp(projectId: string, instruction: string, evidence: ResultEvidence): Promise<void>
  openResultSource(projectId: string, target: string): Promise<import('./result-source').ResultSource | null>
  openResultPreview(projectId: string, target: string): Promise<import('./result-source').PreviewContent>
  openBrowserPreview(projectId: string, source: string, html?: string): Promise<import('./browser-preview').BrowserPreview>
  closeBrowserPreview(url: string): Promise<void>
  onCanvasProposed(callback: (canvas: CanvasDoc, project?: Project) => void): () => void
  onCanvasEdited(callback: (canvas: CanvasDoc, change: 'graph' | 'groups' | 'review' | 'refresh' | 'checkpoints') => void): () => void
  onCanvasRenamed(callback: (id: string, title: string, lastInteractedAt?: number) => void): () => void
  setCanvasCompleted(id: string, completed: boolean): Promise<void>
  setAutoCompleteDays(days?: number): Promise<void>
  onCanvasCompletion(callback: (ids: string[], completed: boolean, lastInteractedAt?: number) => void): () => void
  reviewCanvas(id: string, decision: 'accept' | 'reject', nodeId?: string, base?: CanvasBase): Promise<CanvasDoc>
  setTabs(tabs: string[], activeId: string, pinnedTabs?: string[]): Promise<void>
  interact?(canvasId: string): Promise<void>
  setCanvasGroups(canvasId: string, groups: CanvasGroupState[], base?: CanvasBase): Promise<void>
  save(graph: Graph, canvasId: string, groups?: CanvasGroupState[], base?: CanvasBase): Promise<void>
  run(graph: Graph, canvasId: string, mode: RunMode, base?: CanvasBase): Promise<RunState | void>
  stop(canvasId: string): Promise<void>
  codexStatus(): Promise<CodexStatus>
  listModels(projectId: string | undefined, provider?: string): Promise<ModelCatalog>
  listProviders(): Promise<Provider[]>
  saveProvider(input: ProviderInput): Promise<Provider[]>
  deleteProvider(id: string): Promise<Provider[]>
  mcpServerStatus(): Promise<McpServerStatus>
  createMcpKey(projectIds: McpAuthorizationKey['projectIds']): Promise<{ key: McpAuthorizationKey; token: string }>
  revokeMcpKey(id: string): Promise<void>
  getUpdateStatus(): Promise<UpdateState>
  checkForUpdates(): Promise<UpdateState>
  installUpdate(version: string): Promise<{ version: string; launched: boolean }>
  sendChat(chatId: string, projectId: string, message: string, settings?: ModelSettings, mentions?: Mention[],
    context?: ContextLinks): Promise<string>
  openChat?(chatId: string, projectId: string): Promise<void>
  closeChat(chatId: string): Promise<void>
  saveChatResultNotes?(chatId: string, index: number, output: string, notes: ResultNote[]): Promise<void>
  steer(steerId: string, message: string, mentions?: Mention[]): Promise<void>
  onSteerReady(callback: (target: SteerTarget, steerId: string) => void): () => void
  answerPrompt(id: number, attemptId: string, answer: CodexAnswer | null, pins?: ChoicePin[]): Promise<void>
  onPrompt(callback: (requests: PromptRequest[]) => void): () => void
  onUsage(callback: (event: UsageAttempt, canvasId: string) => void): () => void
  onProgress(callback: (event: Progress, canvasId: string, graph?: Graph) => void): () => void
  onActivity(callback: (event: Activity, canvasId: string) => void): () => void
  onBuildDecisions?(callback: (update: BuildPublication) => void): () => void
  onRunStarted?(callback: (run: RunState, progress: Progress[], local?: boolean) => void): () => void
  onRunStopping?(callback: (canvasId: string, dispatchId: string) => void): () => void
  onRunEnded?(callback: (canvasId: string, dispatchId: string, error?: string, run?: RunState) => void): () => void
  onChatSession?(callback: (event: ChatSessionEvent) => void): () => void
  onChatProgress(callback: (event: ChatProgress, chatId: string) => void): () => void
  onChatEnded?(callback: (chatId: string, status: 'completed' | 'error', reply: string) => void): () => void
}

declare global {
  interface Window {
    graphit: Graphit
  }
}
