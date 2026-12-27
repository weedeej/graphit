import { McpServer, ProtocolError, ProtocolErrorCode, type ListToolsResult } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { version } from '../package.json'
import type { ExternalApplication } from './application'
import {
  ExternalTargetError, externalTargets, parseExternalTarget, resolveExternalTarget, targetUnavailable,
} from './external-targets'

const invalidArguments = 'Use only the arguments shown in tools/list.'
const id = z.string().regex(/\S/, 'Use a non-blank ID from graphit_list_targets.')

export type ExternalConnection = {
  connectionId: string
  // Discovery and invocation require tool access. Reading a project's data also requires project access.
  authorize: (request: { connectionId: string; tool: string; projectId?: string }) => boolean
}

// Create a separate server for each connection. Neither MCP client metadata nor tool inputs establish its identity.
export function createExternalMcpServer(
  application: Pick<ExternalApplication, 'snapshot'>,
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

  function readOnly<Shape extends z.ZodRawShape>(
    name: string, description: string, shape: Shape,
    read: (input: z.output<z.ZodObject<Shape>>, includeProject: (projectId: string) => boolean) => Record<string, unknown>,
  ) {
    const inputSchema = z.strictObject(shape, { error: invalidArguments })
    registered.add(name)
    server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: true } }, input => {
      try {
        const data = read(input, projectId => allowed(name, projectId))
        const structuredContent = { ...data, connectionId }
        return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] }
      } catch (error) {
        const text = error instanceof ExternalTargetError ? error.message : 'Could not read Graphit targets. Retry the request.'
        return { isError: true, content: [{ type: 'text', text }] }
      }
    })
  }

  readOnly('graphit_list_targets', 'List available projects, canvases, nodes and Quick Chats.', {},
    (_, includeProject) => externalTargets(application.snapshot(), includeProject))

  readOnly('graphit_resolve_target',
    'Supply projectId alone for a project. Add canvasId for a canvas, canvasId and nodeId for a node, or only chatId for a Quick Chat.',
    { projectId: id, canvasId: id.optional(), nodeId: id.optional(), chatId: id.optional() },
    (input, includeProject) => {
      const target = parseExternalTarget(input)
      if (!includeProject(target.projectId)) throw new ExternalTargetError(targetUnavailable)
      return { target: resolveExternalTarget(application.snapshot(), target) }
    })

  return server
}
