// Disposable MCP test host. Seed an example unless the test needs a fresh profile.
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { finished } from 'node:stream/promises'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'
import { seedExample } from './example.mjs'

const { outputFiles } = await build({
  stdin: {
    contents: "export * from './src/application'; export * from './src/external-mcp'",
    resolveDir: join(import.meta.dirname, '..'),
  },
  bundle: true, platform: 'node', packages: 'external', write: false,
})
const service = {}
const require = createRequire(import.meta.url)
compileFunction(outputFiles[0].text, ['module', 'require'])(service, require)
const { createApplication, createExternalMcpServer } = service.exports

export const profileWrites = [
  'graphit_save_provider', 'graphit_delete_provider', 'graphit_set_auto_complete_days', 'graphit_branch_result',
  'graphit_get_update_status', 'graphit_check_for_updates', 'graphit_install_update',
]
export const expectedTools = [
  'graphit_open_chat', 'graphit_get_chat', 'graphit_send_chat', 'graphit_follow_chat', 'graphit_close_chat',
  'graphit_get_live_turn', 'graphit_steer', 'graphit_answer_question',
  ...profileWrites, 'graphit_get_codex_status', 'graphit_list_models', 'graphit_list_providers', 'graphit_get_settings',
  'graphit_get_model_preferences', 'graphit_set_model_preference', 'graphit_get_model_settings', 'graphit_set_model_settings',
  'graphit_create_canvas', 'graphit_get_canvas', 'graphit_get_project', 'graphit_get_project_rules',
  'graphit_list_projects', 'graphit_list_targets', 'graphit_open_project', 'graphit_rename_canvas',
  'graphit_resolve_target', 'graphit_set_canvas_completed',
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
].sort()

export function isolatedHost(safeStorage = { isEncryptionAvailable: () => false }, openWeb, { empty = false, updates, onIdle } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-mcp-')))
  const userData = join(root, 'profile'), sourceRoot = join(root, 'project')
  mkdirSync(sourceRoot)
  if (empty) mkdirSync(userData)
  else seedExample(userData, sourceRoot)
  const open = () => createApplication({ userData, sourceRoot, safeStorage, openWeb, updates, onIdle })
  let application = open()
  return {
    root, userData,
    attachDesktop: () => application.attachDesktop(),
    shutdown: () => application.shutdown(),
    get desktop() { return application.desktop },
    get external() { return application.external },
    async startHttp() {
      const current = application
      await current.startMcpServer()
      return current.desktop.mcpServerStatus()
    },
    restart() {
      application.shutdown()
      application = open()
    },
    server: connection => createExternalMcpServer(application.external, connection),
    async close() {
      application.shutdown()
      await rm(root, { recursive: true, force: true, maxRetries: 10 })
    },
  }
}

if (process.argv[1] && !relative(process.argv[1], import.meta.filename)) {
  const { serveStdio } = require('@modelcontextprotocol/server/stdio')
  const host = isolatedHost()
  try {
    const { projects: [{ id }] } = host.desktop.snapshot()
    const connectionId = randomUUID()
    serveStdio(() => host.server({
      connectionId,
      authorize: ({ tool, projectId }) => (tool === 'graphit_list_targets' || tool === 'graphit_resolve_target') &&
        (projectId === undefined || projectId === id),
    }))
    await finished(process.stdin)
  } finally {
    await host.close()
  }
}
