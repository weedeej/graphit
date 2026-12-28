import { isAbsolute, sep } from 'node:path'
import { McpServer, ProtocolError, ProtocolErrorCode, type ListToolsResult } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { version } from '../package.json'
import type { ExternalApplication } from './application'
import {
  ExternalTargetError, externalProject, externalProjects, externalTargets, parseExternalTarget, resolveExternalTarget, targetUnavailable,
} from './external-targets'
import { cyberAccessPrograms } from './shared'

const invalidArguments = 'Use only the arguments shown in tools/list.'
const id = z.string().regex(/\S/, 'Use a non-blank ID from graphit_list_targets.')
const canvasIds = { projectId: id, canvasId: id }
const setting = z.string().regex(/\S/).optional()
const modelSettings = z.strictObject({
  provider: setting, model: setting, effort: setting, serviceTier: setting, cyberAccessProgram: z.enum(cyberAccessPrograms).optional(),
}, { error: invalidArguments })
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
  // Discovery and invocation require tool access. Reading a project's data also requires project access.
  authorize: (request: { connectionId: string; tool: string; projectId?: string }) => boolean
}

// Create a separate server for each connection. Neither MCP client metadata nor tool inputs establish its identity.
export function createExternalMcpServer(
  application: Pick<ExternalApplication, 'snapshot' | 'projectRules' | 'openProject' | 'newCanvas' | 'renameCanvas' | 'setCanvasCompleted'>,
  { connectionId, authorize }: ExternalConnection,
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
    // The SDK drops this key while decoding an argument record, before strict tool validation.
    const args = request.params?.arguments
    if (args && Object.hasOwn(args, '__proto__')) {
      return { isError: true, content: [{ type: 'text', text: invalidArguments }] }
    }
    return next(request, context)
  })

  function tool<Shape extends z.ZodRawShape>(
    name: string, access: 'read' | 'write', description: string, shape: Shape,
    execute: (input: z.output<z.ZodObject<Shape>>, includeProject: IncludeProject) => ToolData | Promise<ToolData>,
  ) {
    const inputSchema = z.strictObject(shape, { error: invalidArguments })
    const annotations = { readOnlyHint: access === 'read' }
    registered.add(name)
    server.registerTool(name, { description, inputSchema, annotations }, async input => {
      try {
        const data = await execute(input, projectId => allowed(name, projectId))
        const structuredContent = { ...data, connectionId }
        return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] }
      } catch (error) {
        // Filesystem and provider errors may include private paths or settings.
        const text = error instanceof ExternalTargetError ? error.message : 'Operation unavailable. Check the arguments and your access.'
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
    { projectId: id, canvasId: id.optional(), nodeId: id.optional(), chatId: id.optional() },
    (input, includeProject) => {
      const target = parseExternalTarget(input)
      if (!includeProject(target.projectId)) throw new ExternalTargetError(targetUnavailable)
      return { target: resolveExternalTarget(application.snapshot(), target) }
    })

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

  tool('graphit_open_project', 'write', 'Open an absolute local folder, reusing its project if known. Return the project and canvas.',
    { folder: z.string().refine(localFolder, 'Use an absolute local folder path.') },
    async ({ folder }, includeProject) => {
      const opened = await application.openProject(folder, includeProject)
      const { project, canvas } = select(opened.project.id, includeProject)
      return { project, canvas: canvas(opened.canvas.id) }
    })

  tool('graphit_get_canvas', 'read', 'Read the saved canvas graph and groups.', canvasIds,
    ({ projectId, canvasId }, includeProject) => ({ canvas: select(projectId, includeProject).canvas(canvasId) }))

  tool('graphit_create_canvas', 'write', 'Create a canvas in a project, optionally choosing model settings.',
    { projectId: id, modelSettings: modelSettings.optional() },
    async ({ projectId, modelSettings }, includeProject) => {
      select(projectId, includeProject)
      const doc = await application.newCanvas(projectId, modelSettings, includeProject)
      return { canvas: select(projectId, includeProject).canvas(doc.id) }
    })

  tool('graphit_rename_canvas', 'write', 'Set the canvas title. An empty string restores the untitled name.',
    { ...canvasIds, title: z.string() },
    async ({ projectId, canvasId, title }, includeProject) => {
      select(projectId, includeProject).canvas(canvasId)
      await application.renameCanvas(canvasId, title)
      return { canvas: select(projectId, includeProject).canvas(canvasId) }
    })

  tool('graphit_set_canvas_completed', 'write', 'Set completed to true to mark the canvas complete or false to reopen it.',
    { ...canvasIds, completed: z.boolean() },
    async ({ projectId, canvasId, completed }, includeProject) => {
      select(projectId, includeProject).canvas(canvasId)
      await application.setCanvasCompleted(canvasId, completed)
      return { canvas: select(projectId, includeProject).canvas(canvasId) }
    })

  return server
}
