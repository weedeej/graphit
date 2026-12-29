import { isAbsolute, sep } from 'node:path'
import { McpServer, ProtocolError, ProtocolErrorCode, type ListToolsResult } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { version } from '../package.json'
import {
  evidenceSelection, exactResult, externalResult, passage, pinFields, resultIds, resultNotes, selectionGuidance, steeringSelection,
} from './external-results'
import type { ExternalApplication, LiveTarget } from './application'
import {
  ExternalTargetError, externalProject, externalProjects, externalTargets, parseExternalTarget, resolveExternalTarget, targetUnavailable,
} from './external-targets'
import type { Adoption } from './git-compare'
import { UpdateError } from './github-updates'
import { RequiredProducerError, type GraphEdit } from './graph-edits'
import type { NodeInputPatch } from './node-inputs'
import { pinKinds, pinScopes } from './project-pins'
import { cyberAccessPrograms, type OpenedProject, type RunMode } from './shared'

const invalidArguments = 'Use only the arguments shown in tools/list.'
const id = z.string().regex(/\S/, 'Use a non-blank ID from graphit_list_targets.')
const canvasIds = { projectId: id, canvasId: id }
const nodeIds = { ...canvasIds, nodeId: id }
const nodeFields = { title: z.string().optional(), instruction: z.string().optional() }
const coordinates = { x: z.number(), y: z.number() }
const edge = { source: id, target: id }
const nonblank = z.string().regex(/\S/)
const launchIds = { ...canvasIds, requestId: nonblank }
const dispatchIds = { ...canvasIds, runId: nonblank, dispatchId: nonblank }
const waitFields = { ...dispatchIds, timeoutMs: z.int32().nonnegative().optional() }
type WaitInput = z.output<z.ZodObject<typeof waitFields>> & { afterRevision?: number }
const launchHelp = 'Acknowledges launch with runId and dispatchId without waiting for completion. ' +
  'Reuse requestId to recover the same acknowledgement. Choose a new ID for new work.'
const needFields = { producerIds: z.array(nonblank).nonempty(), reason: nonblank }
const needs = z.array(z.union([
  z.strictObject({ kind: z.literal('source'), ...needFields }, { error: invalidArguments }),
  z.strictObject({ kind: z.enum(['artifact', 'runtime']), target: nonblank, ...needFields }, { error: invalidArguments }),
])).optional()
const proposedNode = z.strictObject({
  id: nonblank, title: nonblank, instruction: nonblank, needs,
}, { error: invalidArguments })
const reference = { id, nodeId: id.optional() }
const references = z.array(z.strictObject(reference, { error: invalidArguments })).optional()
const ranges = z.array(z.strictObject({
  ...reference, start: z.int().nonnegative(), end: z.int().positive(),
}, { error: invalidArguments })).optional()
const mentions = z.strictObject({ title: ranges, instruction: ranges }, { error: invalidArguments }).optional()
const chatIds = { projectId: id, chatId: id }
const chatLinks = { references, detachedMentions: references, excludedPins: z.array(nonblank).optional() }
const context = z.strictObject({
  ...chatLinks, excludedParents: z.array(id).optional(),
  includedAncestors: z.array(id).optional(), excludeEvidence: z.boolean().optional(),
}, { error: invalidArguments }).nullable().optional()
const targetIds = { projectId: id, canvasId: id.optional(), nodeId: id.optional(), chatId: id.optional() }
const liveHelp = 'Supply projectId with canvasId and nodeId, or with chatId.'
const choicePins = z.array(z.strictObject({
  fieldIndex: z.int().nonnegative(), kind: z.enum(pinKinds), scope: z.enum(pinScopes),
}, { error: invalidArguments })).nonempty().optional()
const setting = nonblank.optional()
const modelSettings = z.strictObject({
  provider: setting, model: setting, effort: setting, serviceTier: setting, cyberAccessProgram: z.enum(cyberAccessPrograms).optional(),
}, { error: invalidArguments })
const selection = modelSettings.refine(value => !value.provider || !!value.model, 'Choose a model for this provider.').nullable()
const providerHeader = z.strictObject({ name: nonblank, value: setting }, { error: invalidArguments })
const resultHelp = 'Copy the IDs, exact output and any attemptId from graphit_get_result.'
const pinIds = { projectId: id, id: nonblank, revision: z.int().positive(), confirm: z.literal(true) }
const checkout = { root: nonblank, branch: nonblank.nullable(), head: nonblank.nullable() }
const change = { path: z.string().min(1), group: z.enum(['staged', 'unstaged', 'untracked', 'conflicted']) }
const gitFile = z.strictObject({ ...checkout, ...change }, { error: invalidArguments })
const branchBase = z.strictObject({
  repo: z.strictObject({
    ...checkout,
    changes: z.array(z.strictObject({
      ...change, originalPath: change.path.optional(), status: nonblank, reportedEdit: z.boolean(),
    }, { error: invalidArguments })),
  }, { error: invalidArguments }),
  revision: nonblank, recorded: z.boolean(),
}, { error: invalidArguments })
const adoption = { anchorId: id, revision: nonblank, ids: z.array(nonblank).nonempty() }
const gitRow = z.int().nonnegative()
const gitReview = { ...targetIds, file: gitFile, revision: nonblank }
const gitDecision = { ...gitReview, ids: z.array(nonblank).nonempty() }
const picks = z.array(z.strictObject({
  path: z.string().min(1), revision: nonblank, hunks: z.array(gitRow).nonempty().optional(),
}, { error: invalidArguments }))
const gitRequest = z.strictObject({ ...checkout, picks }, { error: invalidArguments })
const gitHelp = 'Reuse the file from graphit_git_diff and the latest review.revision, including after comments. ' + liveHelp
type SettingsOperations = 'codexStatus' | 'listModels' | 'listProviders' | 'saveProvider' | 'deleteProvider' |
  'getUpdateStatus' | 'checkForUpdates' | 'installUpdate' |
  'setAutoCompleteDays' | 'setModelPreference' | 'getModelSettings' | 'setModelSettings'
type IncludeProject = (projectId: string) => boolean
type ToolData = Record<string, unknown>

// Reject shares, device paths and alternate streams before any filesystem access.
// The library resolves local aliases and checks the resulting project before opening it.
function localFolder(path: string) {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || path.includes('\0')) return false
  if (sep !== '\\') return true
  return /^[a-z]:[\\/]/i.test(path) && path.slice(3).split(/[\\/]/).every(part => part === '.' || part === '..' ||
    !(/[:*?"<>|\x00-\x1f]|[ .]$/.test(part) || /^(con(in\$|out\$)?|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³]) *(\.|$)/i.test(part)))
}

export type ExternalConnection = {
  connectionId: string
  revoked?: AbortSignal
  // Only a profile-wide grant can include checkouts outside the saved projects.
  allProjects?: () => boolean
  // Discovery and invocation require tool access. Reading a project's data also requires project access.
  authorize: (request: { connectionId: string; tool: string; projectId?: string }) => boolean
}

// Create a separate server for each connection. Neither MCP client metadata nor tool inputs establish its identity.
export function createExternalMcpServer(
  application: Pick<ExternalApplication, 'snapshot' | 'projectRules' | 'openProject' | 'newCanvas' | 'renameCanvas' | 'setCanvasCompleted'
    | 'openQuickChat' | 'getQuickChat' | 'startQuickChat' | 'closeQuickChat' | 'subscribe'
    | 'getLiveTurn' | 'steerLive' | 'answerLiveQuestion'
    | 'planRun' | 'launchRun' | 'stopRun' | 'getRun' | 'getActivity' | 'waitRun'
    | 'saveResultNotes' | 'saveChatResultNotes' | 'proposeResultFollowUp' | 'openResultSource' | 'resultPreview'
    | 'listPins' | 'pinResult' | 'changePin' | 'gitFor' | 'experimentsFor'
    | SettingsOperations
    | 'editGraph' | 'graphHistory' | 'travelGraph' | 'getNodeInputs' | 'setNodeInputs' | 'proposeCanvas' | 'reviewCanvas'>,
  { connectionId, authorize, revoked, allProjects }: ExternalConnection,
) {
  if (typeof connectionId !== 'string' || !connectionId.trim() || typeof authorize !== 'function') {
    throw new Error('An external connection requires an identity and an authorization policy.')
  }
  const server = new McpServer({ name: 'Graphit', version }, { capabilities: { tools: { listChanged: false } } })
  const registered = new Set<string>()

  function allowed(tool: string, projectId?: string) {
    try {
      return authorize({ connectionId, tool, projectId }) === true
    } catch {
      return false
    }
  }

  server.server.use('tools/list', async (request, context, next) => {
    const result = await next(request, context) as ListToolsResult
    return { ...result, tools: result.tools.filter(tool => allowed(tool.name)) }
  })
  server.server.use('tools/call', (request, context, next) => {
    const name = request.params?.name
    if (typeof name !== 'string' || !registered.has(name) || !allowed(name)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Tool unavailable. Check tools/list and your access.')
    }
    // Record decoding drops this key before the tool can validate the submitted fields.
    const args = request.params?.arguments
    const values = name === 'graphit_answer_question' && args && typeof args === 'object' && 'values' in args && args.values
    if ((args && Object.hasOwn(args, '__proto__')) || (values && Object.hasOwn(values, '__proto__'))) {
      return { isError: true, content: [{ type: 'text', text: invalidArguments }] }
    }
    return next(request, context)
  })

  function tool<Shape extends z.ZodRawShape>(
    name: string, access: 'read' | 'write', description: string, shape: Shape,
    execute: (input: z.output<z.ZodObject<Shape>>, includeProject: IncludeProject, signal: AbortSignal) => ToolData | Promise<ToolData>,
  ) {
    const inputSchema = z.strictObject(shape, { error: invalidArguments })
    const annotations = { readOnlyHint: access === 'read' }
    registered.add(name)
    server.registerTool(name, { description, inputSchema, annotations }, async (input, { mcpReq }) => {
      try {
        const data = await execute(input, projectId => allowed(name, projectId), mcpReq.signal)
        const structuredContent = { ...data, connectionId }
        return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] }
      } catch (error) {
        // Filesystem and provider errors may include private paths or settings.
        const text = error instanceof ExternalTargetError || error instanceof UpdateError
          ? error.message : 'Operation unavailable. Check the arguments and your access.'
        return { isError: true, content: [{ type: 'text', text }] }
      }
    })
  }

  function select(projectId: string, includeProject: IncludeProject) {
    if (!includeProject(projectId)) throw new ExternalTargetError(targetUnavailable)
    return externalProject(application.snapshot(), projectId)
  }

  tool('graphit_list_targets', 'read', 'List available projects, canvases, nodes and Quick Chats.', {},
    (_, includeProject) => externalTargets(application.snapshot(), includeProject))

  tool('graphit_resolve_target', 'read',
    'Supply projectId alone for a project. Add canvasId for a canvas, canvasId and nodeId for a node, or only chatId for a Quick Chat.',
    targetIds,
    (input, includeProject) => {
      const target = parseExternalTarget(input)
      if (!includeProject(target.projectId)) throw new ExternalTargetError(targetUnavailable)
      return { target: resolveExternalTarget(application.snapshot(), target) }
    })

  async function chat(
    { projectId, chatId }: { projectId: string; chatId?: string }, includeProject: IncludeProject,
    operation: () => ToolData | Promise<ToolData>,
  ) {
    if (!includeProject(projectId)) throw new ExternalTargetError(targetUnavailable)
    const result = await operation()
    if (!includeProject(projectId) || result.projectId !== projectId || (chatId && result.chatId !== chatId)) {
      throw new ExternalTargetError(targetUnavailable)
    }
    return result
  }

  tool('graphit_open_chat', 'write', 'Open the project’s temporary Quick Chat on the desktop, reusing an open chat.',
    { projectId: id }, (target, scope) => chat(target, scope, () => application.openQuickChat(target.projectId)))

  tool('graphit_get_chat', 'read',
    'Read an open Quick Chat, including turn timing, subagent activity, current reply, settings, pins, usage and revision.',
    chatIds, (target, scope) => chat(target, scope, () => application.getQuickChat(target.projectId, target.chatId)))

  tool('graphit_send_chat', 'write',
    'Send one message and return the accepted turn immediately. Follow its revision for replies. ' +
    'Mention ranges cover @text in UTF-16 with an exclusive end. Omit context to keep linked references and pin exclusions, or send {} to clear.',
    { ...chatIds, message: nonblank, modelSettings: selection.unwrap().optional(), mentions: ranges,
      context: z.strictObject(chatLinks, { error: invalidArguments }).optional() },
    ({ message, modelSettings, mentions, context, ...target }, scope) => chat(target, scope, () =>
      application.startQuickChat(target.chatId, target.projectId, message, modelSettings, mentions, context)))

  tool('graphit_follow_chat', 'read',
    'Wait for a newer Quick Chat revision or closed: true. Pass the last revision as afterRevision. An optional timeoutMs returns the current view even if unchanged.',
    { ...chatIds, afterRevision: z.int().nonnegative(), timeoutMs: z.int32().nonnegative().optional() },
    ({ projectId, chatId, afterRevision, timeoutMs }, scope, request) => chat({ projectId, chatId }, scope, async () => {
      const current = application.getQuickChat(projectId, chatId)
      if (afterRevision > current.revision) throw new ExternalTargetError('Use a revision from this chat.')
      if (afterRevision < current.revision || timeoutMs === 0) return current
      const signal = revoked ? AbortSignal.any([request, revoked]) : request
      signal.throwIfAborted()
      // Subscribe synchronously with the read. A disconnected follower leaves the active turn alone.
      await new Promise<void>(resolve => {
        const unsubscribe = application.subscribe((...[channel, id]) => {
          if (channel === 'chat-changed' && id === chatId) finish()
        })
        const timer = timeoutMs === undefined ? undefined : setTimeout(finish, timeoutMs)
        signal.addEventListener('abort', finish)
        function finish() {
          clearTimeout(timer)
          signal.removeEventListener('abort', finish)
          unsubscribe()
          resolve()
        }
      })
      signal.throwIfAborted()
      if (!scope(projectId)) throw new ExternalTargetError(targetUnavailable)
      try {
        return application.getQuickChat(projectId, chatId)
      } catch (error) {
        if (error instanceof ExternalTargetError) return { projectId, chatId, closed: true }
        throw error
      }
    }))

  tool('graphit_close_chat', 'write', 'Close the temporary Quick Chat on all clients, stopping its active reply and discarding the chat.',
    chatIds, (target, scope) => chat(target, scope, async () => {
      await application.closeQuickChat(target.projectId, target.chatId)
      return { ...target, closed: true }
    }))

  async function live(input: unknown, includeProject: IncludeProject, operation: (target: LiveTarget) => ToolData | Promise<ToolData>) {
    const target = parseExternalTarget(input)
    if (!('nodeId' in target || 'chatId' in target)) throw new ExternalTargetError(liveHelp)
    if (!includeProject(target.projectId)) throw new ExternalTargetError(targetUnavailable)
    const result = await operation(target)
    if (!includeProject(target.projectId)) throw new ExternalTargetError(targetUnavailable)
    return { ...result, ...target }
  }

  tool('graphit_get_live_turn', 'read',
    'Read the current steerId when available and pending requests by id, attemptId and kind. ' + liveHelp,
    targetIds, (ids, scope) => live(ids, scope, target => application.getLiveTurn(target)))

  tool('graphit_steer', 'write',
    'Send guidance attributed to this connection using steerId from graphit_get_live_turn. ' +
    'For a selection, send message as guidance with a same-project result, local code, preview target or included pin. ' +
    'Copy exact result IDs, output and attemptId or pin ID and revision. Selection text is quoted without mentions. ' +
    'Returns delivered only after confirmation. Mention ranges cover @text in UTF-16 with an exclusive end. ' + liveHelp,
    { ...targetIds, steerId: nonblank, message: nonblank, mentions: ranges, selection: steeringSelection.optional() },
    ({ steerId, message, mentions, selection, ...ids }, scope) => live(ids, scope, async target => {
      if (selection) {
        if (mentions?.length) throw new ExternalTargetError('Omit mentions when steering with a selection.')
        const reads = selection.kind === 'pin' ? ['graphit_list_pins'] : ['graphit_get_result']
        if (selection.kind === 'code') reads.push('graphit_open_result_source')
        if (selection.kind === 'preview') reads.push('graphit_get_result_preview')
        const canRead = (id: string) => scope(id) && reads.every(name => allowed(name) && allowed(name, id))
        if (application.getLiveTurn(target).steerId !== steerId) throw new ExternalTargetError(targetUnavailable)
        message = await selectionGuidance(application, target, selection, message, canRead)
        if (!canRead(target.projectId)) throw new ExternalTargetError(targetUnavailable)
      }
      try {
        await application.steerLive(target, steerId, message, mentions, connectionId)
      } catch (error) {
        if (error instanceof ExternalTargetError) throw error
        throw new ExternalTargetError('Delivery unconfirmed. Check the target and refresh graphit_get_live_turn.')
      }
      return { steerId, delivered: true }
    }))

  tool('graphit_answer_question', 'write',
    'Answer an input request only. Use its id as requestId and copy attemptId from graphit_get_live_turn. ' +
    'Send values keyed by field ID and optional node choice pins, or cancel without values or pins. ' + liveHelp,
    { ...targetIds, requestId: z.int().positive(), attemptId: nonblank, action: z.enum(['send', 'cancel']),
      values: z.record(z.string(), z.string()).optional(), pins: choicePins },
    ({ requestId, attemptId, action, values, pins, ...ids }, scope) => live(ids, scope, async target => {
      if (action === 'send' && !values) throw new ExternalTargetError('Supply values keyed by question field ID.')
      if (action === 'cancel' && (values || pins)) throw new ExternalTargetError('Omit values and pins when cancelling.')
      await application.answerLiveQuestion(target, requestId, attemptId, { action, values: values ?? {} }, pins)
      return { requestId, attemptId, answered: true }
    }))

  tool('graphit_get_codex_status', 'read', 'Check Codex installation, version and sign-in status.', {},
    async () => ({ status: await application.codexStatus() }))

  if (allProjects?.() === true) {
    tool('graphit_get_update_status', 'read', 'Read the running Graphit version and last update check without contacting GitHub.',
      {}, () => application.getUpdateStatus())
    tool('graphit_check_for_updates', 'write', 'Check GitHub for a newer stable version of Graphit.',
      {}, () => application.checkForUpdates())
    tool('graphit_install_update', 'write',
      'Request a desktop confirmation to download and verify the availableVersion, close idle Graphit and open interactive setup.',
      { version: nonblank }, ({ version }, _, signal) =>
        application.installUpdate(version, revoked ? AbortSignal.any([signal, revoked]) : signal))
  }

  tool('graphit_list_providers', 'read', 'List saved providers with key presence and header names only.', {},
    async () => ({ providers: await application.listProviders() }))

  tool('graphit_save_provider', 'write',
    'Add a provider or edit by id. Omit apiKey or headers to keep them. Clear with "" or [] respectively. Omit a saved header’s value to reuse it.',
    { id: setting, name: nonblank, baseUrl: nonblank, apiKey: z.string().optional(), headers: z.array(providerHeader).optional() },
    async input => ({ providers: await application.saveProvider(input) }))

  tool('graphit_delete_provider', 'write', 'Confirm removal of a saved provider by id and clear its project defaults.',
    { id: nonblank, confirm: z.literal(true) },
    async ({ id }) => ({ providers: await application.deleteProvider(id) }))

  tool('graphit_list_models', 'read',
    'List models and defaults. For a saved provider, pass its ID from graphit_list_providers with or without projectId. ' +
    'For Codex, supply projectId and optionally a named Codex provider. Standard speed uses serviceTier "default" on Codex or where tiers are listed.',
    { projectId: id.optional(), provider: setting },
    async ({ projectId, provider }, includeProject) => {
      if (projectId !== undefined) select(projectId, includeProject)
      const catalog = await application.listModels(projectId, provider)
      if (!allowed('graphit_list_models', projectId)) throw new ExternalTargetError(targetUnavailable)
      return catalog
    })

  function settings() {
    return { autoCompleteDays: application.snapshot().autoCompleteDays ?? null }
  }

  tool('graphit_get_settings', 'read', 'Read the profile’s inactive canvas completion period. Null means disabled.', {}, settings)

  tool('graphit_set_auto_complete_days', 'write',
    'Complete inactive canvases after this many days, including eligible canvases now. Send null to disable.',
    { days: z.int().positive().nullable() },
    async ({ days }) => {
      await application.setAutoCompleteDays(days ?? undefined)
      return settings()
    })

  tool('graphit_get_model_preferences', 'read', 'Read project defaults for new canvases, agent-created nodes and Quick Chat.',
    { projectId: id },
    ({ projectId }, includeProject) => {
      if (!includeProject(projectId)) throw new ExternalTargetError(targetUnavailable)
      const session = application.snapshot()
      externalProject(session, projectId)
      const project = session.projects.find(item => item.id === projectId)!
      return { projectId, modelPreferences: project.modelPreferences ?? {} }
    })

  tool('graphit_set_model_preference', 'write', 'Set a project default. Send null to reset or {} to select Codex defaults.',
    { projectId: id, scope: z.enum(['agentNode', 'quickChat']), modelSettings: selection },
    async ({ projectId, scope, modelSettings }, includeProject) => {
      select(projectId, includeProject)
      const modelPreferences = await application.setModelPreference(projectId, scope, modelSettings ?? undefined)
      return { projectId, modelPreferences }
    })

  function modelTarget(input: unknown, includeProject: IncludeProject) {
    const target = parseExternalTarget(input)
    if (!('canvasId' in target || 'chatId' in target)) throw new ExternalTargetError('Choose a canvas, node or Quick Chat.')
    if (!includeProject(target.projectId)) throw new ExternalTargetError(targetUnavailable)
    resolveExternalTarget(application.snapshot(), target)
    return target
  }

  tool('graphit_get_model_settings', 'read',
    'Read the selection and effective settings. Supply projectId with canvasId, canvasId and nodeId, or chatId.',
    targetIds, (input, includeProject) => application.getModelSettings(modelTarget(input, includeProject)))

  tool('graphit_set_model_settings', 'write',
    'Replace a canvas, node or Quick Chat selection. Use graphit_list_models for choices. Send null to reset or {} to select Codex defaults.',
    { ...targetIds, modelSettings: selection },
    ({ modelSettings, ...ids }, includeProject) =>
      application.setModelSettings(modelTarget(ids, includeProject), modelSettings ?? undefined, connectionId))

  tool('graphit_list_projects', 'read', 'List available projects and their folders.', {},
    (_, includeProject) => ({ projects: externalProjects(application.snapshot(), includeProject) }))

  tool('graphit_get_project', 'read', 'Inspect a project and list all its saved canvases.', { projectId: id },
    ({ projectId }, includeProject) => {
      const { project, canvases } = select(projectId, includeProject)
      return { project, canvases: canvases() }
    })

  tool('graphit_get_project_rules', 'read', 'Read the project rules shown by Graphit.', { projectId: id },
    async ({ projectId }, includeProject) => {
      select(projectId, includeProject)
      const rules = await application.projectRules(projectId)
      if (!includeProject(projectId)) throw new ExternalTargetError(targetUnavailable)
      return { projectId, rules }
    })

  function openedProject(opened: OpenedProject, includeProject: IncludeProject) {
    const { project, canvas } = select(opened.project.id, includeProject)
    return { project, canvas: opened.canvas && canvas(opened.canvas.id) }
  }

  tool('graphit_open_project', 'write',
    'Open an absolute local folder, reusing its project if known. Return the project and a saved canvas or null. ' +
    'Use graphit_create_canvas to create a canvas. With access to all projects, supply recoverProjectId to reconnect ' +
    'a recovered project whose folder is empty to its original folder.',
    { folder: z.string().refine(localFolder, 'Use an absolute local folder path.'), recoverProjectId: id.optional() },
    async ({ folder, recoverProjectId }, scope) => {
      // Reconnecting an existing ID can grant access to a previously unknown folder.
      if (recoverProjectId !== undefined && (allProjects?.() !== true || !scope(recoverProjectId))) {
        throw new ExternalTargetError(targetUnavailable)
      }
      return openedProject(await application.openProject(folder, scope, recoverProjectId), scope)
    })

  tool('graphit_get_canvas', 'read', 'Read the saved canvas graph, groups and this connection’s canUndo and canRedo flags.',
    canvasIds, ({ projectId, canvasId }, includeProject) => {
      const canvas = select(projectId, includeProject).canvas(canvasId)
      const { canUndo, canRedo } = application.graphHistory(canvasId, connectionId)
      return {
        canvas,
        canUndo: canUndo && allowed('graphit_undo_graph') && allowed('graphit_undo_graph', projectId),
        canRedo: canRedo && allowed('graphit_redo_graph') && allowed('graphit_redo_graph', projectId),
      }
    })

  tool('graphit_create_canvas', 'write', 'Create a canvas in a project, optionally choosing model settings. Set empty to true to omit the initial Start Node.',
    { projectId: id, modelSettings: modelSettings.optional(), empty: z.boolean().optional() },
    async ({ projectId, modelSettings, empty }, includeProject) => {
      select(projectId, includeProject)
      const doc = await application.newCanvas(projectId, modelSettings, includeProject, empty)
      return { canvas: select(projectId, includeProject).canvas(doc.id) }
    })

  tool('graphit_rename_canvas', 'write', 'Set the canvas title. An empty string restores the untitled name.',
    { ...canvasIds, title: z.string() },
    async ({ projectId, canvasId, title }, includeProject) => {
      select(projectId, includeProject).canvas(canvasId)
      await application.renameCanvas(canvasId, title, connectionId)
      return { canvas: select(projectId, includeProject).canvas(canvasId) }
    })

  tool('graphit_set_canvas_completed', 'write', 'Set completed to true to mark the canvas complete or false to reopen it.',
    { ...canvasIds, completed: z.boolean() },
    async ({ projectId, canvasId, completed }, includeProject) => {
      select(projectId, includeProject).canvas(canvasId)
      await application.setCanvasCompleted(canvasId, completed)
      return { canvas: select(projectId, includeProject).canvas(canvasId) }
    })

  async function launch(
    { projectId, canvasId, requestId }: { projectId: string; canvasId: string; requestId: string },
    mode: RunMode, includeProject: IncludeProject,
  ) {
    select(projectId, includeProject).canvas(canvasId)
    const result = await application.launchRun({ projectId, canvasId }, mode, connectionId, requestId)
    if (!includeProject(projectId)) throw new ExternalTargetError(targetUnavailable)
    return result
  }

  tool('graphit_plan_run', 'read',
    'Check Run and Resume availability, execution order, blocked paths and checkpoint changes without launching. ' +
    'Supply nodeId to also preview Retry for that task.',
    { ...canvasIds, nodeId: id.optional() },
    (target, scope) => observe(target, scope, () => application.planRun(target)))

  tool('graphit_start_run', 'write', 'Start a fresh run of the saved canvas. ' + launchHelp, launchIds,
    (input, scope) => launch(input, 'run', scope))

  tool('graphit_resume_run', 'write', 'Resume unfinished work from saved checkpoints. ' + launchHelp, launchIds,
    (input, scope) => launch(input, 'resume', scope))

  tool('graphit_retry_node', 'write', 'Retry only the selected node after its parents have completed. ' + launchHelp,
    { ...launchIds, nodeId: id }, (input, scope) => launch(input, { retry: input.nodeId }, scope))

  tool('graphit_stop_run', 'write', 'Request a stop for the exact runId and dispatchId returned on launch.',
    dispatchIds,
    async (target, includeProject) => {
      select(target.projectId, includeProject).canvas(target.canvasId)
      const result = await application.stopRun(target)
      if (!includeProject(target.projectId)) throw new ExternalTargetError(targetUnavailable)
      return result
    })

  async function observe(
    { projectId, canvasId }: { projectId: string; canvasId: string }, includeProject: IncludeProject,
    operation: () => ToolData | Promise<ToolData>,
  ) {
    if (!includeProject(projectId)) throw new ExternalTargetError(targetUnavailable)
    const result = await operation()
    if (!includeProject(projectId) || result.projectId !== projectId || result.canvasId !== canvasId) {
      throw new ExternalTargetError(targetUnavailable)
    }
    return result
  }

  tool('graphit_get_run', 'read',
    'Read run and node progress, timing, active steps, outstanding requests, blocked and failed work, activity including subagents, edits, builds and usage. ' +
    'Omit both runId and dispatchId for the latest dispatch or supply both to require an exact match.',
    { ...canvasIds, runId: nonblank.optional(), dispatchId: nonblank.optional() },
    (target, scope) => observe(target, scope, () => application.getRun(target)))

  tool('graphit_get_activity', 'read',
    'Read the canvas Activity log, including subagents, timing, reported edits and usage across runs. Supply nodeId for a single node’s history.',
    { ...canvasIds, nodeId: id.optional() },
    (target, scope) => observe(target, scope, () => application.getActivity(target)))

  function waitRun({ afterRevision, timeoutMs, ...target }: WaitInput, scope: IncludeProject, request: AbortSignal) {
    const signal = revoked ? AbortSignal.any([request, revoked]) : request
    return observe(target, scope, () => application.waitRun(target, { afterRevision, timeoutMs, signal }))
  }

  tool('graphit_wait_run', 'read',
    'Wait until this dispatch completes, fails, stops or is interrupted. Optional timeoutMs returns the current view if still running.',
    waitFields, waitRun)

  tool('graphit_follow_run', 'read',
    'Wait for progress or a terminal state on this dispatch. Pass the last revision as afterRevision to receive changes and the latest view. ' +
    'Optional timeoutMs returns the current view even if unchanged.',
    { ...waitFields, afterRevision: z.int().nonnegative() }, waitRun)

  tool('graphit_get_node', 'read', 'Read the saved node, including any pending or rejected review state.',
    nodeIds,
    ({ projectId, canvasId, nodeId }, includeProject) => {
      const { graph } = select(projectId, includeProject).canvas(canvasId)
      const matches = graph.nodes.filter(node => node.id === nodeId)
      if (matches.length !== 1) throw new ExternalTargetError(targetUnavailable)
      return { projectId, canvasId, node: matches[0] }
    })

  tool('graphit_get_result', 'read',
    'Read output, timing, rendered text, notes, evidence, sources and previews. Supply projectId with canvasId and nodeId or with chatId and one-based turn. ' +
    'An optional attemptId must match the latest attempt. Supply a passage to list sources for that selection.',
    { ...resultIds, passage: passage.optional() }, ({ passage, ...ids }, scope) => externalResult(application, ids, scope).view(passage))

  tool('graphit_save_result_notes', 'write',
    'Replace all notes or clear with []. Quote UTF-16 ranges from output for plain passages or rendered with exclusive end for formatted ones. ' +
    'Preview feedback uses a snapshot revision, viewport pixels and a fractional rect. ' + resultHelp,
    { ...exactResult, notes: resultNotes },
    ({ notes, ...ids }, scope) => externalResult(application, ids, scope).save(notes))

  tool('graphit_propose_follow_up', 'write',
    'Propose a separate pending canvas from full output, a UTF-16 passage, a saved passage annotation or a failedChecks id. ' +
    'Use kind activity and a failed tool id from graphit_get_activity for a node’s historical log. ' +
    'Use rendered and exclusive end for formatted quotes. Instructions stay separate. ' + resultHelp,
    { ...exactResult, instruction: nonblank, selection: evidenceSelection },
    async ({ instruction, selection, ...ids }, scope) => {
      if (selection.kind === 'activity' && (!allowed('graphit_get_activity') || !allowed('graphit_get_activity', ids.projectId))) {
        throw new ExternalTargetError(targetUnavailable)
      }
      const evidence = externalResult(application, ids, scope).evidence(selection)
      const doc = await application.proposeResultFollowUp(ids.projectId, instruction, evidence, scope)
      return { canvas: select(ids.projectId, scope).canvas(doc.id) }
    })

  tool('graphit_open_result_source', 'write',
    'Choose a target from sources and repeat any selected passage. Read a project text file or open a web link in the browser only after confirm: true. ' + resultHelp,
    { ...exactResult, target: nonblank, confirm: z.boolean().optional(), passage: passage.optional() },
    ({ target, confirm, passage, ...ids }, scope) => externalResult(application, ids, scope).open(target, confirm, passage))

  tool('graphit_get_result_preview', 'read',
    'Read a source from previews as untrusted HTML or a static image with its snapshot revision. ' + resultHelp,
    { ...exactResult, source: nonblank },
    ({ source, ...ids }, scope) => externalResult(application, ids, scope).preview(source))

  async function experiment(
    projectId: string, includeProject: IncludeProject, refresh: string,
    operation: (commands: ReturnType<ExternalApplication['experimentsFor']>) => Promise<ToolData>,
  ) {
    select(projectId, includeProject)
    try {
      const commands = application.experimentsFor({ projectId, includeProject, allProjects: () => allProjects?.() === true })
      const result = await operation(commands)
      if (!includeProject(projectId)) throw new ExternalTargetError(targetUnavailable)
      return result
    } catch (error) {
      if (!includeProject(projectId)) throw new ExternalTargetError(targetUnavailable)
      if (error instanceof ExternalTargetError) throw error
      const message = error instanceof Error ? error.message : ''
      if (message === 'Enter a valid new local branch name.' || message === 'That branch already exists. Choose another name.') {
        throw new ExternalTargetError(message)
      }
      if (message.startsWith('Could not finish setting up branch ') || message.startsWith('Could not save the experiment.')) {
        throw new ExternalTargetError('Setup incomplete. Check local branches and worktrees before retrying.')
      }
      if (message.startsWith('Changes were applied. Check the recovery folders')) {
        throw new ExternalTargetError('Changes were applied. Inspect the recovery folders beside the changed files.')
      }
      if (message.startsWith('Local files changed during adoption. Check the recovery folders')) {
        throw new ExternalTargetError('Local files changed during adoption. Inspect the recovery folders before retrying.')
      }
      throw new ExternalTargetError('Experiment unavailable. Check access and refresh ' + refresh + '.')
    }
  }

  tool('graphit_branch_bases', 'read',
    'List authorized checkouts, uncommitted changes and starting revisions for a settled result. ' + resultHelp,
    exactResult, (input, scope) => experiment(input.projectId, scope, 'graphit_branch_bases', async commands => {
      const origin = externalResult(application, input, scope).origin()
      return { bases: await commands.branchBases(origin, input.output) }
    }))

  tool('graphit_branch_result', 'write',
    'Create a new local branch, isolated project and pending canvas. Copy a complete base with a revision from graphit_branch_bases. ' +
    'Uncommitted changes stay in the source checkout. ' + resultHelp,
    { ...exactResult, base: branchBase, branch: nonblank.trim(), instruction: nonblank.trim() },
    ({ base, branch, instruction, ...input }, scope) => experiment(input.projectId, scope, 'graphit_branch_bases', async commands => {
      const origin = externalResult(application, input, scope).origin()
      return openedProject(await commands.branchResult(origin, input.output, base, branch, instruction), scope)
    }))

  tool('graphit_experiment_groups', 'read',
    'List comparison groups for a source or experiment project. Each group identifies a source project, checkout root and anchorId.',
    { projectId: id }, ({ projectId }, scope) => experiment(projectId, scope, 'graphit_list_projects',
      async commands => ({ groups: await commands.experimentGroups() })))

  tool('graphit_compare_experiments', 'read',
    'Compare authorized alternatives, including diffs, selectable changes, results and checks. Use an anchorId from graphit_experiment_groups.',
    { anchorId: id }, ({ anchorId }, scope) => experiment(anchorId, scope, 'graphit_experiment_groups',
      async commands => ({ anchorId, comparison: await commands.compareExperiments() })))

  function adopt(anchorId: string, scope: IncludeProject, request: Adoption) {
    return experiment(anchorId, scope, 'graphit_compare_experiments and graphit_review_adoption',
      async commands => ({ anchorId, review: await commands.adoptExperiments(request) }))
  }

  tool('graphit_review_adoption', 'read',
    'Preview the combined diff and conflicts. Copy anchorId, comparison.revision and distinct change IDs from graphit_compare_experiments.',
    adoption, ({ anchorId, revision, ids }, scope) => adopt(anchorId, scope, { revision, ids }))

  tool('graphit_apply_adoption', 'write',
    'Apply the reviewed diff to the source working tree without staging or committing. ' +
    'Reuse the same selection and review.token from graphit_review_adoption.',
    { ...adoption, token: nonblank }, ({ anchorId, revision, ids, token }, scope) => adopt(anchorId, scope, { revision, ids, apply: token }))

  async function pins(projectId: string, scope: IncludeProject, change?: () => Promise<void>) {
    select(projectId, scope)
    if (change) {
      await change()
      if (!scope(projectId)) throw new ExternalTargetError(targetUnavailable)
    }
    const pins = await application.listPins(projectId)
    if (!scope(projectId)) throw new ExternalTargetError(targetUnavailable)
    return { pins }
  }

  tool('graphit_list_pins', 'read', 'List active project, canvas and node pins with their sources and revisions.',
    { projectId: id }, ({ projectId }, scope) => pins(projectId, scope))

  tool('graphit_create_pin', 'write',
    'Confirm reviewed text from a settled node result. Quick Chat cannot create pins. ' + resultHelp,
    { ...nodeIds, output: nonblank, attemptId: nonblank.optional(), ...pinFields, confirm: z.literal(true) },
    ({ kind, scope, text, confirm, ...ids }, includeProject) => {
      externalResult(application, ids, includeProject).requireOutput()
      const { projectId, output, ...origin } = ids
      return pins(projectId, includeProject, () => application.pinResult(projectId, origin, output, { kind, scope, text }))
    })

  tool('graphit_edit_pin', 'write', 'Confirm changes to an active pin at its current revision, preserving its source.',
    { ...pinIds, ...pinFields },
    ({ projectId, id, revision, confirm, ...draft }, scope) =>
      pins(projectId, scope, () => application.changePin(projectId, id, revision, draft)))

  tool('graphit_retire_pin', 'write', 'Confirm retirement at the current pin revision. Retired pins cannot be restored.',
    pinIds, ({ projectId, id, revision }, scope) =>
      pins(projectId, scope, () => application.changePin(projectId, id, revision, null)))

  async function git(
    input: unknown, includeProject: IncludeProject,
    operation: (commands: ReturnType<ExternalApplication['gitFor']>) => Promise<ToolData>,
  ) {
    const target = parseExternalTarget(input)
    if (!('nodeId' in target || 'chatId' in target)) throw new ExternalTargetError(liveHelp)
    if (!includeProject(target.projectId)) throw new ExternalTargetError(targetUnavailable)
    let result
    try {
      result = await operation(application.gitFor(target, includeProject, () => allProjects?.() === true))
    } catch (error) {
      if (!includeProject(target.projectId)) throw new ExternalTargetError(targetUnavailable)
      if (error instanceof ExternalTargetError) throw error
      // A failed save can follow a successful rejection. Never forward paths or storage errors.
      const message = error instanceof Error ? error.message : ''
      if (message.startsWith('The working tree was updated. Could not save the review.') ||
          message.startsWith('The rejection was applied,')) {
        throw new ExternalTargetError('The rejection was applied. Refresh graphit_git_changes before continuing.')
      }
      if (message.startsWith('The file changed during review. The original was preserved at ')) {
        throw new ExternalTargetError('The file changed during review. Inspect the preserved original beside the file before retrying.')
      }
      throw new ExternalTargetError('Git operation unavailable. Refresh graphit_git_changes and review your selection again.')
    }
    if (!includeProject(target.projectId)) throw new ExternalTargetError(targetUnavailable)
    return { ...target, ...result }
  }

  tool('graphit_git_changes', 'read',
    'List checkouts and staged, unstaged, untracked and conflicted files for a task node or open Quick Chat. ' + liveHelp,
    targetIds, (ids, scope) => git(ids, scope, async commands => ({ repositories: await commands.gitChanges() })))

  tool('graphit_git_diff', 'read',
    'Read the diff, review revision, comments, eligible edits and staging options. Copy checkout and file fields from graphit_git_changes. ' + liveHelp,
    { ...targetIds, file: gitFile }, ({ file, ...ids }, scope) =>
      git(ids, scope, async commands => ({ review: await commands.gitReview(file) })))

  tool('graphit_git_history', 'read',
    'Read local file history across renames. Copy checkout and file fields from graphit_git_changes. ' + liveHelp,
    { ...targetIds, file: gitFile }, ({ file, ...ids }, scope) =>
      git(ids, scope, async commands => ({ history: await commands.gitFile({ ...file, view: 'history' }) })))

  tool('graphit_git_comment', 'write',
    'Comment on a numbered old or new line using its zero-based row in the full diff. ' + gitHelp,
    { ...gitReview, line: gitRow, text: nonblank }, ({ file, revision, line, text, ...ids }, scope) =>
      git(ids, scope, async commands => ({ review: await commands.gitReview(file, { kind: 'comment', revision, line, text }) })))

  tool('graphit_git_accept', 'write',
    'Accept pending change IDs without modifying files or staging. ' + gitHelp,
    gitDecision, ({ file, revision, ids, ...target }, scope) =>
      git(target, scope, async commands => ({ review: await commands.gitReview(file, { kind: 'accept', revision, ids }) })))

  tool('graphit_git_reject', 'write',
    'Revert only selected pending change IDs in the working tree. Confirm the selection with confirm: true. ' + gitHelp,
    { ...gitDecision, confirm: z.literal(true) }, ({ file, revision, ids, confirm, ...target }, scope) =>
      git(target, scope, async commands => ({ review: await commands.gitReview(file, { kind: 'reject', revision, ids }) })))

  for (const kind of ['stage', 'unstage'] as const) {
    tool('graphit_git_' + kind, 'write',
      (kind === 'stage' ? 'Stage' : 'Unstage') + ' independently of acceptance when review.staging is present. ' +
      'Choose a hunk row from review.staging.hunks or omit hunk for the whole file. ' + gitHelp,
      { ...gitReview, hunk: gitRow.optional() }, ({ file, revision, hunk, ...ids }, scope) =>
        git(ids, scope, async commands => {
          await commands.gitStage(file, { kind, revision, hunk })
          return { staged: kind === 'stage' }
        }))
  }

  tool('graphit_git_commit_preview', 'read',
    'Send the checkout from graphit_git_changes with picks: [] for staged files. Pick paths with their revisions and optional hunk lines to review the combined diff. ' + liveHelp,
    { ...targetIds, request: gitRequest }, ({ request, ...ids }, scope) =>
      git(ids, scope, async commands => ({ preview: await commands.gitCommitPreview(request) })))

  tool('graphit_git_commit', 'write',
    'Commit locally without pushing. Confirm the exact request, preview revision and message with confirm: true after reviewing graphit_git_commit_preview. ' + liveHelp,
    { ...targetIds, request: gitRequest.extend({ picks: picks.nonempty() }), revision: nonblank, message: nonblank, confirm: z.literal(true) },
    ({ request, revision, message, confirm, ...ids }, scope) =>
      git(ids, scope, async commands => ({ commitId: await commands.gitCommit(request, { revision, message }) })))

  async function nodeInputs(projectId: string, canvasId: string, nodeId: string, includeProject: IncludeProject, patch?: NodeInputPatch) {
    select(projectId, includeProject).canvas(canvasId)
    const result = patch === undefined ? await application.getNodeInputs(canvasId, nodeId)
      : await application.setNodeInputs(canvasId, nodeId, patch, connectionId)
    if (result.projectId !== projectId || !includeProject(projectId)) throw new ExternalTargetError(targetUnavailable)
    return result
  }

  tool('graphit_get_node_inputs', 'read',
    'Read saved text, mentions, context and needs with available outputs, producerIds, pins and resultEvidence.',
    nodeIds, ({ projectId, canvasId, nodeId }, scope) => nodeInputs(projectId, canvasId, nodeId, scope))

  tool('graphit_set_node_inputs', 'write',
    'Update saved inputs using choices from graphit_get_node_inputs. References link snapshots by canvas id and optional nodeId. ' +
    'On pending nodes, edit title, instruction or both and include mention ranges only for fields whose text changes. ' +
    'Graphit rejects the entire edit if it includes context or needs on a pending node. ' +
    'Mention ranges cover @text in UTF-16 with an exclusive end. Detached whole-canvas mentions retain live access. ' +
    'Needs use direct parent IDs. Arrays replace, [] clears and null resets context.',
    { ...nodeIds, ...nodeFields, mentions, context, needs },
    ({ projectId, canvasId, nodeId, ...patch }, scope) => nodeInputs(projectId, canvasId, nodeId, scope, patch))

  async function edit(projectId: string, canvasId: string, includeProject: IncludeProject, change: GraphEdit) {
    select(projectId, includeProject).canvas(canvasId)
    try {
      const created = await application.editGraph(canvasId, change, connectionId)
      return { ...created, canvas: select(projectId, includeProject).canvas(canvasId) }
    } catch (error) {
      if (error instanceof RequiredProducerError && includeProject(projectId)) {
        throw new ExternalTargetError('Node ' + JSON.stringify(error.childId) + ' requires this producer. ' +
          'Check graphit_get_node_inputs and update its needs before removing the producer or its connection.')
      }
      throw error
    }
  }

  tool('graphit_clean_graph', 'write', 'Arrange multiple nodes using the desktop layout without changing connections.',
    canvasIds, ({ projectId, canvasId }, scope) => edit(projectId, canvasId, scope, { kind: 'clean' }))

  for (const direction of ['undo', 'redo'] as const) {
    tool('graphit_' + direction + '_graph', 'write',
      (direction === 'undo' ? 'Undo' : 'Redo') + ' a saved graph edit from this connection. Check graphit_get_canvas for availability.',
      canvasIds, async ({ projectId, canvasId }, scope) => {
        select(projectId, scope).canvas(canvasId)
        await application.travelGraph(canvasId, connectionId, direction)
        return { canvas: select(projectId, scope).canvas(canvasId) }
      })
  }

  tool('graphit_add_node', 'write',
    'Add a node at canvas coordinates and return its nodeId. To connect from an existing node, use its ID and outgoing=true in port. Use false for the reverse.',
    { ...canvasIds, ...coordinates, ...nodeFields, port: z.strictObject({ id, outgoing: z.boolean() }, { error: invalidArguments }).optional() },
    ({ projectId, canvasId, ...args }, scope) => edit(projectId, canvasId, scope, { kind: 'add', ...args }))

  tool('graphit_edit_node', 'write',
    'Set title, instruction or both, including on pending nodes. An empty string clears the field. Edits preserve review status.',
    { ...nodeIds, ...nodeFields },
    ({ projectId, canvasId, ...args }, scope) => edit(projectId, canvasId, scope, { kind: 'edit', ...args }))

  tool('graphit_move_nodes', 'write', 'Move nodes to absolute canvas coordinates.',
    { ...canvasIds, positions: z.array(z.strictObject({ nodeId: id, ...coordinates }, { error: invalidArguments })).nonempty() },
    ({ projectId, canvasId, positions }, scope) => edit(projectId, canvasId, scope, { kind: 'move', positions }))

  tool('graphit_remove_nodes', 'write', 'Remove nodes and their incident connections.',
    { ...canvasIds, nodeIds: z.array(id).nonempty() },
    ({ projectId, canvasId, nodeIds }, scope) => edit(projectId, canvasId, scope, { kind: 'remove', nodeIds }))

  tool('graphit_connect_nodes', 'write', 'Connect source to target by node ID without creating a cycle.',
    { ...canvasIds, ...edge },
    ({ projectId, canvasId, ...args }, scope) => edit(projectId, canvasId, scope, { kind: 'connect', ...args }))

  tool('graphit_disconnect_nodes', 'write', 'Remove the connection from source to target by node ID.',
    { ...canvasIds, ...edge },
    ({ projectId, canvasId, ...args }, scope) => edit(projectId, canvasId, scope, { kind: 'disconnect', ...args }))

  tool('graphit_set_start_node', 'write', 'Choose the Start Node for this canvas.',
    nodeIds,
    ({ projectId, canvasId, nodeId }, scope) => edit(projectId, canvasId, scope, { kind: 'start', nodeId }))

  tool('graphit_group_nodes', 'write', 'Group the selected nodes and return the groupId.',
    { ...canvasIds, nodeIds: z.array(id).nonempty() },
    ({ projectId, canvasId, nodeIds }, scope) => edit(projectId, canvasId, scope, { kind: 'group', nodeIds }))

  tool('graphit_ungroup_nodes', 'write', 'Dissolve a group and keep its nodes.',
    { ...canvasIds, groupId: id },
    ({ projectId, canvasId, groupId }, scope) => edit(projectId, canvasId, scope, { kind: 'ungroup', groupId }))

  tool('graphit_set_group_collapsed', 'write', 'Set collapsed to true to collapse a group or false to expand it.',
    { ...canvasIds, groupId: id, collapsed: z.boolean() },
    ({ projectId, canvasId, ...args }, scope) => edit(projectId, canvasId, scope, { kind: 'collapse', ...args }))

  tool('graphit_propose_canvas', 'write',
    'Submit a new canvas for review. Connect unique local node IDs from one start without cycles. Use direct parent IDs for needs. All nodes start pending.',
    { projectId: id, title: nonblank, nodes: z.array(proposedNode).nonempty(),
      edges: z.array(z.strictObject({ source: nonblank, target: nonblank }, { error: invalidArguments })) },
    async ({ projectId, ...proposal }, includeProject) => {
      select(projectId, includeProject)
      const doc = await application.proposeCanvas(projectId, proposal, includeProject)
      return { canvas: select(projectId, includeProject).canvas(doc.id) }
    })

  tool('graphit_review_canvas', 'write',
    'Accept or reject a proposed node. Omit nodeId to review all pending nodes. To reconsider a rejection, accept that node individually.',
    { ...canvasIds, decision: z.enum(['accept', 'reject']), nodeId: id.optional() },
    async ({ projectId, canvasId, decision, nodeId }, includeProject) => {
      select(projectId, includeProject).canvas(canvasId)
      await application.reviewCanvas(canvasId, decision, nodeId)
      return { canvas: select(projectId, includeProject).canvas(canvasId) }
    })

  return server
}
