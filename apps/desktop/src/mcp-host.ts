import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { BlockList } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { toNodeHandler, type NodeMcpRequestHandler } from '@modelcontextprotocol/node'
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { ExternalApplication } from './application'
import { createExternalMcpServer } from './external-mcp'
import { saveJson } from './graph-store'
import type { McpAuthorizationKey, McpServerStatus, Project } from './shared'

const profileTools = new Set([
  'graphit_save_provider', 'graphit_delete_provider', 'graphit_set_auto_complete_days', 'graphit_branch_result',
  'graphit_get_update_status', 'graphit_check_for_updates', 'graphit_install_update',
])
const httpTools = new Set([
  'graphit_list_targets', 'graphit_resolve_target',
  'graphit_open_chat', 'graphit_get_chat', 'graphit_send_chat', 'graphit_follow_chat', 'graphit_close_chat',
  'graphit_get_live_turn', 'graphit_steer', 'graphit_answer_question',
  'graphit_get_codex_status', 'graphit_list_providers', 'graphit_list_models', 'graphit_get_settings',
  'graphit_get_model_preferences', 'graphit_set_model_preference', 'graphit_get_model_settings', 'graphit_set_model_settings',
  ...profileTools,
  'graphit_list_projects', 'graphit_get_project', 'graphit_get_project_rules', 'graphit_open_project',
  'graphit_get_canvas', 'graphit_create_canvas', 'graphit_rename_canvas', 'graphit_set_canvas_completed',
  'graphit_plan_run', 'graphit_start_run', 'graphit_resume_run', 'graphit_retry_node', 'graphit_stop_run',
  'graphit_get_run', 'graphit_get_activity', 'graphit_wait_run', 'graphit_follow_run',
  'graphit_get_node', 'graphit_add_node', 'graphit_edit_node', 'graphit_move_nodes', 'graphit_remove_nodes',
  'graphit_clean_graph', 'graphit_undo_graph', 'graphit_redo_graph',
  'graphit_get_node_inputs', 'graphit_set_node_inputs',
  'graphit_get_result', 'graphit_save_result_notes', 'graphit_propose_follow_up',
  'graphit_open_result_source', 'graphit_get_result_preview',
  'graphit_branch_bases', 'graphit_experiment_groups', 'graphit_compare_experiments',
  'graphit_review_adoption', 'graphit_apply_adoption',
  'graphit_list_pins', 'graphit_create_pin', 'graphit_edit_pin', 'graphit_retire_pin',
  'graphit_git_changes', 'graphit_git_diff', 'graphit_git_history',
  'graphit_git_comment', 'graphit_git_accept', 'graphit_git_reject',
  'graphit_git_stage', 'graphit_git_unstage', 'graphit_git_commit_preview', 'graphit_git_commit',
  'graphit_connect_nodes', 'graphit_disconnect_nodes', 'graphit_set_start_node',
  'graphit_group_nodes', 'graphit_ungroup_nodes', 'graphit_set_group_collapsed',
  'graphit_propose_canvas', 'graphit_review_canvas',
])
const scope = z.union([z.literal('all'), z.array(z.string().regex(/\S/)).nonempty()])
const configuration = z.strictObject({
  port: z.int().positive().max(65535),
  keys: z.array(z.strictObject({ id: z.uuid(), projectIds: scope, digest: z.hash('sha256') })),
})
type Configuration = z.infer<typeof configuration>

function loadConfiguration(path: string): Configuration {
  try {
    const config = configuration.parse(JSON.parse(readFileSync(path, 'utf8')))
    if (new Set(config.keys.map(key => key.id)).size !== config.keys.length) throw new Error()
    return config
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { port: 0, keys: [] }
    throw new Error('Could not read MCP server settings. Check ' + path + ' and restart Graphit.')
  }
}

function digest(token: string) {
  return createHash('sha256').update(token).digest()
}

function addresses() {
  return Object.values(networkInterfaces()).flatMap(entries =>
    entries?.filter(entry => entry.family === 'IPv4' && !entry.internal && entry.cidr) ?? [])
}

// Serve loopback and directly connected IPv4 networks. Never trust forwarded
// addresses or use a caller-supplied host to construct a discovery URL.
function localRequest({ headers, headersDistinct, socket }: IncomingMessage) {
  const { localAddress, localPort, remoteAddress } = socket
  if (!remoteAddress || !localAddress || headersDistinct.host?.length !== 1) return false
  if (headers.host !== localAddress + ':' + localPort &&
    !(localAddress === '127.0.0.1' && headers.host === 'localhost:' + localPort)) return false
  if (headers.origin !== undefined && headers.origin !== 'http://' + headers.host) return false
  if (localAddress === '127.0.0.1') return remoteAddress === localAddress
  const address = addresses().find(item => item.address === localAddress)
  if (!address?.cidr) return false
  const network = new BlockList()
  network.addSubnet(localAddress, Number(address.cidr.split('/')[1]))
  return network.check(remoteAddress)
}

function reject(response: ServerResponse, status: number, message: string) {
  response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(message)
}

// One host per locked desktop profile. A key identifies one client across
// stateless HTTP exchanges. Every request still has to present its secret.
export class McpHost {
  private readonly path: string
  private config?: Configuration
  private readonly http = createServer()
  private readonly lifetime = new AbortController()
  private readonly grants = new Map<string, AbortController>()
  private handler?: McpHttpHandler
  private startup?: Promise<void>
  private error?: string
  private replies = 0

  constructor(profile: string, private readonly onDrained: () => void) {
    this.path = join(profile, 'mcp-server.json')
  }

  hasPendingReplies() {
    return this.replies > 0
  }

  start(application: ExternalApplication) {
    return this.startup ??= this.listen(application).catch(error => {
      this.error = 'Could not start MCP server. ' + error.message
      this.close()
    })
  }

  private async listen(application: ExternalApplication) {
    this.config = loadConfiguration(this.path)
    this.handler = createMcpHandler(({ authInfo }) => {
      if (!authInfo) throw new Error('Missing MCP authorization.')
      const grant = this.grants.get(authInfo.clientId) ?? new AbortController()
      this.grants.set(authInfo.clientId, grant)
      return createExternalMcpServer(application, {
        connectionId: authInfo.clientId,
        revoked: grant.signal,
        allProjects: () => this.config?.keys.find(item => item.id === authInfo.clientId)?.projectIds === 'all',
        authorize: ({ connectionId, tool, projectId }) => {
          if (!httpTools.has(tool)) return false
          const key = this.config?.keys.find(item => item.id === connectionId)
          if (profileTools.has(tool)) return key?.projectIds === 'all'
          return !!key && (projectId === undefined || key.projectIds === 'all' || key.projectIds.includes(projectId))
        },
      })
    })
    const serve = toNodeHandler(this.handler)
    this.http.on('request', (request, response) => {
      void this.handle(serve, request, response).catch(() => {
        if (response.headersSent) response.destroy()
        else reject(response, 503, 'MCP server unavailable. Check the network and retry.')
      })
    })
    const { signal } = this.lifetime
    const bind = (port: number) => {
      signal.throwIfAborted()
      this.http.listen(port, '0.0.0.0')
      return once(this.http, 'listening', { signal })
    }
    // Keep configured clients working across restarts when the port is free.
    try {
      await bind(this.config.port)
    } catch (error) {
      if (!this.config.port || !['EADDRINUSE', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      await bind(0)
    }
    signal.throwIfAborted()
    this.http.on('error', error => {
      this.error = 'MCP server stopped. Restart Graphit. ' + error.message
      this.close()
    }).unref()
    const address = this.http.address()
    if (address && typeof address === 'object' && this.config.port !== address.port) {
      this.save({ ...this.config, port: address.port })
    }
  }

  private async handle(serve: NodeMcpRequestHandler, request: IncomingMessage, response: ServerResponse) {
    response.setHeader('Cache-Control', 'no-store')
    if (!localRequest(request)) return reject(response, 403, 'Use a local address from Settings > MCP Server.')
    if (request.url !== '/mcp') return reject(response, 404, 'Use the /mcp endpoint.')
    const auth = this.authenticate(request)
    if (!auth) {
      response.setHeader('WWW-Authenticate', 'Bearer realm="Graphit"')
      return reject(response, 401, 'Send a bearer key from Settings > MCP Server > Authorization Keys.')
    }
    // A command can close the last chat before its acknowledgement and the
    // followers' replies reach the socket. Count complete requests until their
    // responses finish or disconnect, excluding standalone event streams.
    const method = request.headers['mcp-method']
    if (request.method === 'POST' && method !== 'events/stream' && method !== 'subscriptions/listen') {
      request.once('end', () => {
        if (response.destroyed) return
        this.replies++
        response.once('close', () => {
          this.replies--
          if (!this.replies) this.onDrained()
        })
      })
    }
    await serve(Object.assign(request, { auth }), response)
  }

  private authenticate(request: IncomingMessage) {
    if (request.headersDistinct.authorization?.length !== 1) return
    const token = /^Bearer +(\S+)$/i.exec(request.headers.authorization ?? '')?.[1]
    if (!token) return
    const presented = digest(token)
    const key = this.config?.keys.find(item => timingSafeEqual(Buffer.from(item.digest, 'hex'), presented))
    if (key) return { clientId: key.id, token, scopes: [] }
  }

  private save(config: Configuration) {
    saveJson(this.path, config)
    this.config = config
  }

  async status(): Promise<McpServerStatus> {
    await this.startup
    const keys = this.config?.keys.map(({ id, projectIds }) => ({ id, projectIds })) ?? []
    if (!this.http.listening || !this.config) return { keys, urls: [], error: this.error ?? 'MCP server is offline.' }
    const { port } = this.config
    const hosts = ['127.0.0.1']
    try {
      for (const { address } of addresses()) hosts.push(address)
    } catch {
      // Loopback is still usable while the system cannot enumerate LAN interfaces.
    }
    return { keys, urls: hosts.map(host => 'http://' + host + ':' + port + '/mcp') }
  }

  create(projectIds: McpAuthorizationKey['projectIds'], projects: Project[]) {
    if (!this.config || !this.http.listening) throw new Error(this.error ?? 'MCP server is offline.')
    if (!scope.safeParse(projectIds).success || (projectIds !== 'all' &&
      (new Set(projectIds).size !== projectIds.length || projectIds.some(id => !projects.some(item => item.id === id))))) {
      throw new Error('Choose specific projects from the current library or select all projects.')
    }
    const key = { id: randomUUID(), projectIds }
    const token = 'graphit_' + key.id + '.' + randomBytes(32).toString('base64url')
    this.save({ ...this.config, keys: [{ ...key, digest: digest(token).toString('hex') }, ...this.config.keys] })
    return { key, token }
  }

  revoke(id: string) {
    if (!this.config?.keys.some(key => key.id === id)) throw new Error('Unknown MCP authorization key. Refresh Settings.')
    this.save({ ...this.config, keys: this.config.keys.filter(key => key.id !== id) })
    this.grants.get(id)?.abort()
    this.grants.delete(id)
  }

  close() {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    for (const grant of this.grants.values()) grant.abort()
    this.grants.clear()
    this.http.close()
    this.http.closeAllConnections()
    void this.handler?.close()
  }
}
