# Graphit external MCP

Graphit starts a [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) MCP server when the desktop starts. It runs in the process that owns the profile and shares the desktop's saved projects and live targets. You can discover and resolve targets without starting an agent, opening Quick Chat or using an `@` mention.

## Connect to the desktop

1. In Graphit, open **Settings → MCP Server**. Copy the URL with `127.0.0.1` for a client on the same computer. For another device, copy the URL for the IPv4 network the devices share.
2. Under **Authorization Keys**, choose **Create key**. Select the projects this client may access or choose **All projects** to include current and future projects. Choose **Create key** and copy the full key before selecting **Done**. Graphit saves a digest and cannot display the secret again.
3. In the client, choose **Streamable HTTP**, paste the URL including `/mcp`, and send the header `Authorization: Bearer <key>` with every request. If the client has a bearer token field, enter only the key. Keep the key out of URLs, command history and source control.
4. Connect and run `tools/list` to see the available tools and their input schemas.

In each authorized project, a client can read graphs and rules, edit canvases, select models, start and stop runs, and read, message or close the shared Quick Chat. It can also [review and revert eligible edits, stage files and commit locally](#git-review-and-local-commits) and [compare experiments and adopt changes](#isolated-branches-and-adoption). Any key can inspect provider metadata, list models for saved providers and read profile settings. Only **All projects** keys can add a new project folder, create isolated branches, manage providers, change automatic canvas completion or [request a Graphit update](#graphit-updates).

Use a separate key per client. The public key ID is the client's `connectionId` across stateless HTTP requests. Clients sharing a key share the same identity and access. To end access, revoke the matching ID under **Authorization Keys**. To change a scope, create a replacement key and revoke the old one.

**Plain HTTP leaves keys, tool arguments and results unencrypted in transit.** Use a trusted LAN or a protected network connection. Anyone with the [bearer key](https://www.rfc-editor.org/rfc/rfc6750#section-5) can exercise its grants. Keep the server off the public internet.

## Try an independent client

From the repository root with dependencies installed, run this in PowerShell 7. Supply the copied URL and key at the prompts. This lists the available tools and resolves a node when one is visible.

```powershell
$env:GRAPHIT_MCP_URL = Read-Host 'Server URL'
$env:GRAPHIT_MCP_KEY = Read-Host 'Authorization key' -MaskInput
try {
@'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

const client = new Client({ name: 'external-client', version: 'test' })
const url = new URL(process.env.GRAPHIT_MCP_URL)
const headers = { Authorization: 'Bearer ' + process.env.GRAPHIT_MCP_KEY }
await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }))
try {
  console.log((await client.listTools()).tools.map(tool => tool.name))
  const list = await client.callTool({ name: 'graphit_list_targets', arguments: {} })
  if (list.isError) throw new Error(list.content[0].text)
  const node = list.structuredContent.nodes[0]
  if (node) {
    const { projectId, canvasId, nodeId } = node
    const result = await client.callTool({
      name: 'graphit_resolve_target', arguments: { projectId, canvasId, nodeId },
    })
    console.log(result.isError ? result.content : result.structuredContent)
  } else {
    console.log('No nodes available to this key.')
  }
} finally {
  await client.close()
}
'@ | node --input-type=module
} finally {
  Remove-Item Env:GRAPHIT_MCP_KEY, Env:GRAPHIT_MCP_URL
}
```

## Find a target

Call `graphit_list_targets` with `{}` to get `projects`, `canvases`, `nodes` and open `chats`. Send only the IDs from the chosen entry to `graphit_resolve_target`.

| Target | Required arguments |
| --- | --- |
| Project | `projectId` |
| Canvas | `projectId`, `canvasId` |
| Node | `projectId`, `canvasId`, `nodeId` |
| Open Quick Chat | `projectId`, `chatId` |

Read `structuredContent` for the inventory or the resolved `target`. Both include `connectionId` alongside the result. Entries contain IDs and display names where available. Chat entries contain only IDs.

An unavailable tool raises `ProtocolError`. Invalid arguments or an unavailable target return `isError: true` with an explanation in `content`. Refresh the list if IDs are stale or mismatched. Graphit never substitutes the active canvas.

## Run the Start Node and open Quick Chat

The [desktop tour](../README.md#get-started) highlights controls and offers **Use Codex** or **Add provider** → **Save** → **Use** in **Settings**. These client calls work independently of the tour. Both nodes and Quick Chat use the installed Codex CLI for tools and approvals, even when a provider supplies the model.

1. Call `graphit_get_codex_status` and check `status.installed`. For Codex, also check `status.signedIn`. For a saved provider, pass its `id` from `graphit_list_providers` as `provider` to `graphit_list_models` and check that `models` is nonempty. This lookup requires neither a project nor a Codex login.
2. Find the folder's `projectId` in `graphit_list_projects`. To use a project-scoped key for a new folder, first add it with **New Project** on the desktop and create a key that includes it. An **All projects** client can call `graphit_open_project` with the absolute local `folder` and use `project.projectId`.
3. Call `graphit_create_canvas` with `projectId`. Keep `canvas.canvasId` and use `canvas.graph.startId` as the Start Node's `nodeId`.
4. For a saved provider, call `graphit_set_model_settings` with `projectId`, `canvasId`, `nodeId` and `modelSettings: { provider, model }`. Use the provider ID and a listed `model`. For either connection, call `graphit_edit_node` with the three IDs and your task in `instruction`.
5. Call `graphit_start_run` with `projectId`, `canvasId` and a new `requestId`. [Follow the run](#follow-a-run) using the returned IDs. Check that the run and Start Node both have `status: "completed"` and that the node has nonempty `output`. This is the result shown under **Output**.
6. Call `graphit_open_chat` with the same `projectId`. A new Quick Chat focuses **Message** without sending anything.

## Quick Chat

Each project has one temporary Quick Chat shared by the desktop and clients with project access. Unsent desktop drafts stay local. Use `graphit_list_targets` to find an open chat without bringing it to the front. Reopening Quick Chat after closing it starts an empty chat with a new `chatId`.

| Tool | Arguments | Effect |
| --- | --- | --- |
| `graphit_open_chat` | `projectId` | Open or focus the project's chat and return its current view. |
| `graphit_get_chat` | `projectId`, `chatId` | Read the chat without changing the desktop selection. |
| `graphit_send_chat` | `projectId`, `chatId`, `message`, optional `modelSettings`, `mentions`, `context` | Return the accepted turn before the reply finishes. Wait for the active reply before sending another message. |
| `graphit_follow_chat` | `projectId`, `chatId`, `afterRevision`, optional `timeoutMs` | Return the latest view as soon as its revision advances, or the current view if the wait expires. |
| `graphit_close_chat` | `projectId`, `chatId` | Stop any active reply and discard the chat for everyone. This call and pending followers receive the IDs and `closed: true`. |

The view includes `connectionId`, `projectId`, `chatId`, `revision`, `turn` (zero before the first message), `turns`, `modelSettings`, `pins`, `needsInput` and the last `submitted` draft and context when available. Each turn contains `text`, `activity`, `reply` and `status` (`waiting`, `completed` or `error`). Pass the latest `revision` as `afterRevision` on each follow, including after reconnecting. Disconnecting leaves the chat running. If a send response is lost, inspect the transcript before resending.

The view also includes `usage` for the entire chat and `attempts` with the one-based turn, provider, model, token counts and Standard API estimate in `estimatedUsd` when known. Missing totals correspond to Unknown in the desktop Usage panel.

Each turn has its own [timing and subagent activity](#timing-and-subagent-activity). Use the turn's `activity` array to follow its workers.

Omit `modelSettings` to continue with the chat's choice. For `mentions`, send an array of [mention ranges](#inspect-and-change-node-inputs) in the message. The `context` object accepts `references`, `detachedMentions` and `excludedPins` using the same formats as node inputs. Omitting `context` keeps linked references and pin exclusions. Send `{}` to clear them. Mentions and detachments apply only to the submitted message.

## Guide a live turn or answer a question

Use the same target IDs for every call. Send `projectId`, `canvasId` and `nodeId` for a node, or `projectId` and `chatId` for Quick Chat. Each successful call returns those IDs and the authenticated `connectionId`.

Call `graphit_get_live_turn` to read `requests` and, while the turn accepts guidance, its `steerId`. An idle target returns an empty request list and no `steerId`. Each request has an `id`, `attemptId` and `kind`. Resolve pending requests before steering.

| Tool | Additional arguments | Result |
| --- | --- | --- |
| `graphit_steer` | Current `steerId`, `message` and optionally either [mention ranges](#inspect-and-change-node-inputs) in `mentions` or a [selection](#steer-with-a-selection) | Returns `steerId` and `delivered: true` after the running turn confirms delivery. |
| `graphit_answer_question` | Request `id` as numeric `requestId`, its `attemptId`, `action` and, for `send`, `values` and optional `pins` | Returns `requestId`, `attemptId` and `answered: true` after sending or cancelling the question. |

The Activity log records external user guidance with the client's `connectionId`. Peer advice carries a `sender` instead. If delivery is unconfirmed, the call returns `isError: true`. Check the log and read the current turn before trying again.

For an `input` request with a visible `prompt`, use `action: "send"` and map each `prompt.fields` ID to a string in `values`. For a fixed choice use the option's `value`. To cancel, use `action: "cancel"` and omit `values` and `pins`. A stale or mismatched response fails. Read the pending requests again before answering a new attempt.

To pin eligible node answers, include a nonempty `pins` array of `{ fieldIndex, kind, scope }` entries. Count fields from zero. Choose `objective`, `constraint`, `reference` or `decision` for `kind` and `project`, `canvas` or `node` for `scope`. Quick Chat answers cannot be pinned.

Use the desktop for private questions without a visible prompt, `approval` requests and MCP `elicitation` requests. Answering a question and [reviewing a proposed canvas](#propose-and-review-a-canvas) grant no runtime permissions.

### Steer with a selection

Choose a running node or Quick Chat and send your guidance in `message`. Put the reviewed context in `selection` and omit `mentions`. Graphit quotes the selection as untrusted text. An `@` in the excerpt grants no access. A nested `result` contains the same project's [result IDs](#results-notes-and-follow-ups), exact `output` and any recorded `attemptId`.

| Selection | What Graphit sends |
| --- | --- |
| `{ kind: "result", result, passage? }` | The full settled reply or selected passage, with its source label. |
| `{ kind: "code", result, target, passage?, start, quote }` | The selected code and its actual path and line range. Repeat the local `target` and any result `passage` used to open the file. Count `start` in UTF-16 units from zero in the returned file text. |
| `{ kind: "preview", result, preview, target, note? }` | The current snapshot reference, target and optional note. Use the same `preview` and `target` as for preview feedback. |
| `{ kind: "pin", id, revision }` | The active pin's text and source. The target must include that pin. |

For results, code and pins, supply optional `editedText` inside `selection` to revise the outgoing excerpt without changing the original. To steer once from a pin draft, use the result selection with your reviewed text. Graphit checks the original selection and blocks credentials and copied sensitive values. Sending guidance has no undo.

## Codex, providers and profile settings

| Tool | Arguments | Result alongside `connectionId` |
| --- | --- | --- |
| `graphit_get_codex_status` | `{}` | `status` with `installed`, plus `version` and `signedIn` when known |
| `graphit_list_models` | `provider` or `projectId` or both | Returns `defaults` and `models`. A saved Graphit provider ID works with or without `projectId`. For Codex, supply `projectId` and optionally a named provider ID from Codex configuration. |
| `graphit_list_providers` | `{}` | `providers` with IDs, names, base URLs, `hasApiKey` and `headerNames` |
| `graphit_save_provider` | `name`, `baseUrl`, optional `id`, `apiKey`, `headers` | Updated `providers`. Omit `id` to add a provider or supply its ID to edit it. |
| `graphit_delete_provider` | `id`, `confirm: true` | Verify the provider in `graphit_list_providers` before confirming. Removes its project defaults and returns the remaining `providers`. |
| `graphit_get_settings` | `{}` | `autoCompleteDays`, or `null` when disabled |
| `graphit_set_auto_complete_days` | `days` | Updated `autoCompleteDays`. A positive whole number immediately completes eligible inactive canvases. Send `null` to disable future automatic completion. |

Only **All projects** keys can discover or call the provider save and delete tools or change automatic completion. To reopen a completed canvas, use `graphit_set_canvas_completed` with `completed` set to `false`.

Provider results never include the saved API key or header values. On edit, omit `apiKey` to keep it or send `""` to clear it. Omit `headers` to keep all headers or supply a replacement array of `{ name, value }` entries. Omit `value` for an existing header to keep its value. Send `[]` to remove all headers. Changing the URL origin requires replacing or removing saved credentials. Use the desktop or a trusted local client when entering secrets.

## Graphit updates

Only **All projects** keys can discover or call these tools. They share the running Windows desktop's **Settings → Updates** state.

| Tool | Arguments | Result alongside `connectionId` |
| --- | --- | --- |
| `graphit_get_update_status` | `{}` | Reads `currentVersion`, `checked`, any `availableVersion` and any active `operation` without contacting GitHub. |
| `graphit_check_for_updates` | `{}` | Checks the latest stable release of `weedeej/graphit` on GitHub. Returns `currentVersion`, `checked: true` and `availableVersion` when a newer release exists. |
| `graphit_install_update` | `version` | Pass the exact `availableVersion` from the latest check. Returns `version` and `launched`. Local cancellation returns `launched: false`. |

An install request opens a confirmation on the Graphit desktop. The person at that computer must approve the download and closure of Graphit. Finish active runs and Git operations and close all Quick Chats first. Graphit checks again before launching setup, so new work can block the update. Clients cannot supply a URL, installer path, launch arguments or confirmation.

After approval, Graphit checks that the release is unchanged and verifies the installer digest and Graphit signature. For private releases the desktop needs [GitHub CLI access](../README.md#install-and-update). A successful launch opens interactive setup and Graphit closes after pending replies drain. Reconnect after Graphit restarts and use `graphit_get_update_status` to verify the installed version. Check again before requesting another update.

## Inspect and change model choices

| Tool | Arguments | Result alongside `connectionId` |
| --- | --- | --- |
| `graphit_get_model_preferences` | `projectId` | `projectId` and `modelPreferences` for agent-created nodes, new Quick Chats and the last canvas choice |
| `graphit_set_model_preference` | `projectId`, `scope`, `modelSettings` | Updated project preferences. Use `agentNode` or `quickChat` for `scope`. Changing the canvas selection updates `lastCanvas`. |
| `graphit_get_model_settings` | Canvas, node or open Quick Chat IDs | `modelSettings` and `effective`, including inheritance |
| `graphit_set_model_settings` | Same IDs plus `modelSettings` | Updated `modelSettings` and `effective` |

Use the [target IDs](#find-a-target) directly as arguments. A selection replaces the whole choice. Choose a `model` from `graphit_list_models`. For a saved Graphit provider or a named Codex provider, include the same `provider` ID alongside the model.

Use the model's `efforts`, `serviceTiers` and `cyber` options to select `effort`, `serviceTier` and `cyberAccessProgram` where supported. In addition to the listed tiers, `serviceTier: "default"` selects **Standard** speed when you omit `provider` or the chosen provider lists tiers for the model. Omitted options use provider defaults.

Send `modelSettings: {}` to choose Codex defaults explicitly. Send `modelSettings: null` to reset. A node then inherits its applicable project or canvas choice. A canvas falls back to Codex. An open Quick Chat takes the project's current Quick Chat default. Changing that project default later leaves an open chat's choice intact. If `effective` is `null`, Graphit leaves the selection to Codex.

## Projects and canvases

Use `graphit_list_projects` to find a folder and its stable `projectId`. Use `graphit_get_project` to find a `canvasId`, including for closed tabs and completed canvases. Keep both IDs when the active tab changes.

| Tool | Arguments | Result alongside `connectionId` |
| --- | --- | --- |
| `graphit_list_projects` | `{}` | `projects` with ID, name, folder and branch when applicable |
| `graphit_get_project` | `projectId` | `project` and `canvases` summaries |
| `graphit_get_project_rules` | `projectId` | `projectId` and `rules` with path and text |
| `graphit_get_canvas` | `projectId`, `canvasId` | Saved `canvas` and this key's `canUndo` and `canRedo` flags |
| `graphit_open_project` | `folder`, optional `recoverProjectId` | Opened `project` and a saved `canvas`, or `canvas: null` for an empty project |
| `graphit_create_canvas` | `projectId`, optional `modelSettings` | New `canvas` |
| `graphit_rename_canvas` | `projectId`, `canvasId`, `title` | Updated `canvas`. Use an empty title to clear it. |
| `graphit_set_canvas_completed` | `projectId`, `canvasId`, `completed` | Updated `canvas`. Send `true` to complete it or `false` to reopen it. |

Opening an absolute local folder reuses its existing project and selects a saved canvas on the desktop when available. For a new or empty project, the current tabs stay unchanged. Use `graphit_create_canvas` with the returned `projectId` to create and select a canvas. Only **All projects** keys can open a folder outside the library.

If recovery leaves a project's `folder` empty, its canvases remain available. To reconnect it, an **All projects** client can pass its `projectId` as `recoverProjectId` alongside the original absolute `folder`. Graphit checks saved run folders for conflicts and keeps the project and canvas IDs. The desktop also offers **Choose folder** on the recovered canvas.

Canvas summaries include `projectId`, `canvasId`, display `name`, saved `title`, `completed`, `pending` and `lastInteractedAt` when available. Each single `canvas` result also contains the saved `graph` and `groups`.

## Run a saved canvas

Include `projectId` and `canvasId` in every call. A key with access to the project can launch its saved work and stop a running dispatch, including one started on the desktop. The canvas can be in a closed tab. Graphit uses its saved graph, project folder and model choices without switching tabs.

| Tool | Additional arguments | Effect |
| --- | --- | --- |
| `graphit_plan_run` | Optional `nodeId` | Inspect Run and Resume before launching. Supply a task ID to preview Retry too. |
| `graphit_start_run` | `requestId` | Start a fresh run from the Start Node. |
| `graphit_resume_run` | `requestId` | Keep valid checkpoints and schedule unfinished work. |
| `graphit_retry_node` | `requestId`, `nodeId` | Run only the selected task. It needs a previous attempt and completed parents. Resume to continue downstream. |
| `graphit_stop_run` | `runId`, `dispatchId` | Request a stop for that exact dispatch. An older dispatch cannot stop its replacement. |

The plan shows the effective `startId`, runnable task IDs in `order`, `blocked` paths and task IDs with `missingInstructions`. Each of `run`, `resume` and the optional `retry` reports `available` and either a `reason` or the task IDs it would schedule (`scheduled`) and the checkpoints it would keep (`retained`) or discard (`cleared`). A partly completed handoff can be both retained and scheduled. Planning checks linked inputs without writing checkpoints or starting work. Launch checks again.

Choose a new nonblank `requestId` for each deliberate launch. If the response is lost, repeat the same call with the same key and ID, even after reconnecting. Graphit returns the original IDs with `replayed: true` and starts no additional work. Reusing that request ID on the same canvas for a different operation or node fails.

Save the returned `projectId`, `canvasId`, `runId` and `dispatchId` together. A fresh start creates a run ID. Resume and Retry keep the existing run ID and issue a new dispatch ID. Launch replies include `connectionId`, `acknowledged: true`, `replayed` and `mode` (`"run"`, `"resume"` or `{ "retry": "<nodeId>" }`). Stop returns the IDs, `connectionId` and `acknowledged: true`.

An acknowledgement confirms Graphit accepted the command. Use the run tools below to check its outcome. The canvas's `completed` flag is a library setting. If the launch itself returns `isError`, check for pending reviews, missing instructions, another running dispatch or unavailable checkpoints before trying again.

## Follow a run

Include `projectId` and `canvasId` in each call. These read-only tools also work for runs started on the desktop.

| Tool | Additional arguments | Result |
| --- | --- | --- |
| `graphit_get_run` | Optional `runId` and `dispatchId` together | Read the latest dispatch. Supply both IDs to require an exact match. A canvas without a run returns an error. |
| `graphit_wait_run` | `runId`, `dispatchId`, optional `timeoutMs` | Wait for the selected dispatch to finish. Return its state and events since the wait began. |
| `graphit_follow_run` | `runId`, `dispatchId`, `afterRevision`, optional `timeoutMs` | Return the current state and newer events as soon as the revision advances or the dispatch finishes. |
| `graphit_get_activity` | Optional `nodeId` | Read the desktop Activity log, reported edits, attempts and usage across runs. Supply a node ID for its log and available upstream and downstream usage. |

Save the four IDs and `revision` from `graphit_get_run`. While `terminal` is false, call `graphit_follow_run` with those IDs and the last revision as `afterRevision`. Repeat with the returned revision, including after reconnecting. Disconnecting leaves the work running. Both waits return the current state when `timeoutMs` expires. Use zero to poll immediately.

Check `status` for `running`, `completed`, `failed`, `stopped` or `interrupted`. A stop in progress sets `stopping`. If Resume, Retry or a new Run replaces the selected dispatch, calls with the old IDs return an error. Read the latest dispatch explicitly to follow the replacement. After a desktop restart the saved outcome remains available, including an interruption, but the in-memory events and revision reset.

The run view includes the following information.

- `progress.completed` and `progress.total` count nodes on the run path. `nodes` includes each node's status, parents, attempts, usage and available output and handoff steps. `activeSteps` identifies running nodes and available step details. A retry can finish while downstream work remains. Check `mode.retry` for the selected node.
- `failed` lists failed nodes and available output. `blocked` includes reasons and `blockedBy` IDs. `requests` identifies live input, approval and elicitation requests by ID, node and attempt. Use [the live turn](#guide-a-live-turn-or-answer-a-question) to inspect a node's pending requests.
- `buildDecisions` gives the child, need, state and reason. A `declared` artifact or runtime need is a requirement for the child to verify. The declaration alone provides no evidence of availability and triggers no automatic build or restart. Source-only needs use `satisfied` because they require no build. All children still wait for their parents to complete.
- `activity` and `editedPaths` cover this dispatch. Reported edits come from completed tool activity.
- `attempts` and `usage` include retained attempts from the same run across retries and resumes. Missing token counts or `estimatedUsd` mean the value is unavailable.

The waits return `events` in revision order. Their `kind` can be `run-started`, `progress`, `activity`, `usage`, `build-decisions`, `prompt`, `run-stopping` or `run-ended`. Repeated updates to an activity entry or usage attempt share a single latest event. Read its current content in the returned view using `entryId` or `attemptId`.

### Timing and subagent activity

The dispatch, nodes, attempts, Quick Chat turns and timed activity entries report `startedAt` and `endedAt` in Unix milliseconds when available. Subtract the start from the end for the elapsed time. For active work with a known start, use the current time until an end arrives. Older records can lack timing. A retry starts a new dispatch and retains earlier attempts with their own timestamps.

Group a worker's public activity by `subagent.id` within its parent node or chat turn and `attemptId`. Workers can share a `name`. The row with `subagent.lifecycle: true` carries the worker's timing, current `subagent.state` (`running`, `waiting`, `blocked`, `completed`, `failed` or `stopped`) and `subagent.streaming` indicator. Use the other rows for individual public updates and tool timings.

## Edit a graph

For direct authoring, call `graphit_create_canvas` and edit the blank Start Node using `canvas.graph.startId`, or choose a saved canvas. Include its `projectId` and `canvasId` in every call below. Each successful change returns the updated `canvas` alongside `connectionId`.

| Tool | Additional arguments | Effect |
| --- | --- | --- |
| `graphit_get_node` | `nodeId` | Returns `projectId`, `canvasId` and the saved `node`, including review flags. |
| `graphit_add_node` | `x`, `y`, optional `title`, `instruction`, `port` | Returns the new `nodeId`. For a connected node, supply `port` as `{ id, outgoing }`. Use `true` to connect from the existing node and `false` to connect to it. |
| `graphit_edit_node` | `nodeId`, `title` or `instruction` or both | Replaces the supplied fields without changing the node's [review state](#propose-and-review-a-canvas). Use an empty string to clear a field. |
| `graphit_move_nodes` | `positions` | Moves each `{ nodeId, x, y }` in the array to absolute canvas coordinates. |
| `graphit_clean_graph` | None | Arranges multiple cards using the desktop layout. Connections and results stay intact. |
| `graphit_undo_graph` | None | Undoes the most recent graph edit available to this key on this canvas. |
| `graphit_redo_graph` | None | Reapplies an undone graph edit. A new edit clears redo. |
| `graphit_remove_nodes` | `nodeIds` | Removes the selected nodes and their connections. |
| `graphit_connect_nodes` | `source`, `target` | Connects the source node ID to the target node ID. |
| `graphit_disconnect_nodes` | `source`, `target` | Removes that directed connection. |
| `graphit_set_start_node` | `nodeId` | Sets the Start Node. |
| `graphit_group_nodes` | `nodeIds` | Groups ungrouped nodes and returns the new `groupId`. |
| `graphit_set_group_collapsed` | `groupId`, `collapsed` | Use `true` to collapse the group or `false` to expand it. |
| `graphit_ungroup_nodes` | `groupId` | Removes the group and keeps the nodes. |

Graphit applies the desktop's graph validation, running canvas restrictions and checkpoint rules. For example, cycles are invalid and changes to task instructions can invalidate saved results downstream.

Check `canUndo` and `canRedo` in `graphit_get_canvas` before reversing an edit. Both are false during a run. Each key has its own history for each canvas, including title changes, model choices, node inputs and new addition cards from runs launched with that key. Reconnecting with the same key keeps the history. A graph edit by another key or the desktop clears it, as does restarting Graphit.

Undo and Redo restore graph data only. Removing an addition card leaves the completed work intact. Deleted logs and invalidated results stay discarded. Proposal decisions survive both operations. Group changes keep their own state and do not consume an undo step.

## Inspect and change node inputs

Call `graphit_get_node_inputs` with `projectId`, `canvasId` and `nodeId`. Call `graphit_set_node_inputs` with the same IDs and the fields to change. Both return the IDs, `connectionId`, saved `title`, `instruction`, `mentions`, `context` and `needs`, plus the available `outputs`, `producerIds`, `pins` and `resultEvidence`.

Send only the fields you want to change. Each supplied array replaces that selection. Send `[]` to clear it. Send `context: null` to restore the default context while keeping mentions and needs.

By default, both `graphit_edit_node` and `graphit_set_node_inputs` shift intact mention ranges and drop those touched by the edit. To supply ranges yourself, use `graphit_set_node_inputs`. A pending node accepts `mentions.title` or `mentions.instruction` only if the same call changes the corresponding `title` or `instruction` text.

| Field to change | How to choose |
| --- | --- |
| `context.excludedParents` | List direct parent IDs to omit their outputs. Each entry in `outputs` shows `nodeId`, `direct` and `included`. |
| `context.includedAncestors` | List earlier ancestor IDs to include their outputs. Changing output choices leaves graph dependencies intact. |
| `context.references` | Link snapshots from this project. Use `{ id }` for a canvas or `{ id, nodeId }` for another node. In both cases `id` is the source canvas ID. Linking a snapshot grants no live access. |
| `mentions.title`, `mentions.instruction` | Supply ordered, non-overlapping ranges with the same target fields plus `start` and `end`. Count UTF-16 code units from zero, starting at `@` and ending just after the name. You can send the new `title` or `instruction` in the same call. |
| `context.detachedMentions` | List mention targets without ranges to detach their snapshots. Detaching also removes any existing reference link to the same target. Remove a target from this list to reconnect its mention. Explicit whole-canvas mentions retain live access even when detached. |
| `context.excludedPins` | List IDs from `pins` to omit those pins for this node. Each applicable pin shows its current `included` state. |
| `context.excludeEvidence` | Send `true` to detach existing result evidence or `false` to reconnect it. The saved `resultEvidence` remains readable, or is `null` if absent. |
| `needs` | For each entry, give a `kind`, a nonempty list of distinct direct parent IDs from `producerIds`, and a `reason`. Use `source` without a target, `artifact` with the built artifact as `target`, or `runtime` with the required loaded capability as `target`. |

`outputs` follows the current run path. `producerIds` lists all directly connected parent tasks, including those outside that path. Update or remove a need before disconnecting its producer.

Graphit validates the change as a single graph edit and reads back the saved selections. If you include `context` or `needs` on a pending node, Graphit rejects the entire edit, including any text changes. The node's model settings also stay locked. Running canvases stay locked.

## Propose and review a canvas

To submit work for review, call `graphit_propose_canvas` with `projectId`, `title`, `nodes` and `edges`. Give each node a unique local `id`, a `title` and an `instruction`. Connect the nodes from a single start using `{ source, target }` edges with those local IDs. For a single node use `edges: []`.

Optional node `needs` entries contain `kind`, `producerIds` naming direct parents and `reason`. For `artifact` or `runtime`, also supply `target`. For `source`, omit it.

The returned `canvas` contains newly assigned IDs. All nodes are pending. Inspect them with `graphit_get_canvas` or `graphit_get_node`.

To revise a pending node, call `graphit_edit_node` or [`graphit_set_node_inputs`](#inspect-and-change-node-inputs) with `projectId`, `canvasId` and the saved `nodeId`. Supply `title`, `instruction` or both. The node stays pending. While any node is pending, Graphit locks the canvas title and graph structure and blocks Run, Resume and Retry for the entire canvas.

Call `graphit_review_canvas` with `projectId`, `canvasId` and `decision` set to `accept` or `reject`. Supply a saved `nodeId` to review that node, or omit it to decide all remaining pending nodes. Both decisions keep the edited text. A canvas decision preserves earlier decisions. To reconsider a rejection, accept that node individually. Review returns the updated `canvas` without starting a run. Each scheduled node needs nonblank instructions to run.

## Results, notes and follow-ups

Call `graphit_get_result` with `projectId` and either `canvasId` and `nodeId` or `chatId` and a one-based `turn`. Supply `attemptId` to require a particular attempt. The result includes the IDs, `status`, `source` label, original `output`, formatted text in `rendered`, `notes`, `sources` and `previews`. Available evidence includes `checks`, `failedChecks`, `editedPaths`, `resultRevisions`, `additions` and any `resultEvidence` carried by the node.

Results include the selected node or turn's [timing](#timing-and-subagent-activity). Each check retains its own timing, `attemptId` and `subagent` details when recorded.

A node can have evidence with `status: null` and `output: ""` before a follow-up runs or after an instruction edit clears its result. You can still propose a follow-up on a listed failed check.

For each call below, send the same IDs, exact `output` and the returned `attemptId` when present. A retry invalidates an earlier selection even when the output matches. Refresh the result before selecting again.

| Tool | Additional arguments | Effect |
| --- | --- | --- |
| `graphit_open_result_source` | `target` from `sources` and any `passage` used to find it | Returns `source` with the project file's path, text and optional line. To open an HTTP(S) link on the desktop, confirm the destination with `confirm: true`. This returns `source: null`. |
| `graphit_get_result_preview` | `source` from `previews` | Returns `preview` with source and revision, plus `content` with HTML or a static PNG, JPEG or WebP data URL. |
| `graphit_save_result_notes` | `notes` | Replaces the list and returns the updated result. Include unchanged notes to keep them. Send `[]` to clear all. Closing Quick Chat discards its notes. |
| `graphit_propose_follow_up` | `instruction`, `selection` | Creates a separate [pending canvas](#propose-and-review-a-canvas) with evidence separate from instructions. Returns `canvas` without starting a run. |

A passage has `{ quote, start, plain, end? }`. Count UTF-16 offsets from zero in `output` for `plain: true`. For `plain: false`, use `rendered` and include the exclusive `end`. Formatted quotes can include visible line and paragraph breaks. These breaks do not advance the offsets. Add `note` to save a passage annotation.

To find sources in a selection, call `graphit_get_result` again with the IDs, current `attemptId` if present and `passage`. Choose a returned destination in `sources`. This also works for a selected single-line path without a file extension. Formatted link labels resolve to their destinations.

A preview note has `{ preview, target, note }`. Use the current preview revision and a target with `kind: "region"`, `rect` in viewport fractions and `viewport` in CSS pixels. HTML also supports `kind: "element"` with a `selector` and optional scroll coordinates. You can keep or remove existing feedback after the preview changes.

For a follow-up, choose `{ kind: "output" }`, `{ kind: "passage", quote, start, plain, end? }`, or `{ kind: "annotation", annotation }` with an unchanged saved passage note. These choices require a settled reply. Use `{ kind: "check", id }` from `failedChecks` even while the reply is in progress.

For a failed tool from an earlier node attempt, use `{ kind: "activity", id }` with its entry ID from `graphit_get_activity` for that node. Send the current exact result alongside this selection. Graphit uses the recorded failure text for the proposal.

## Isolated branches and adoption

Start from a settled, nonempty [node or Quick Chat result](#results-notes-and-follow-ups). Both branch tools take its IDs, exact `output` and any `attemptId`.

1. Call `graphit_branch_bases` to list `bases` for the [authorized checkouts](#git-review-and-local-commits). Inspect each `repo` and its `changes`. A recorded `revision` is the result commit. When `recorded` is false, Graphit uses the current HEAD. A null revision means there is no commit to branch from.
2. With an **All projects** key, call `graphit_branch_result` with the same result fields, an entire unchanged entry from `bases` as `base`, a new local `branch` name and an alternative `instruction`. Graphit creates a separate worktree and returns its new `project` and pending `canvas`. Uncommitted changes stay in the source checkout.
3. Check `project.branch` and `project.folder` in the response. Use `project.projectId` and `canvas.canvasId` to [review the canvas](#propose-and-review-a-canvas) before starting a run.

To compare or adopt, the key needs access to the source project, the original checkout and the experiment projects it uses. Graphit omits other alternatives. The originating chat can be closed.

1. Call `graphit_experiment_groups` with the source or experiment `projectId`. Each entry in `groups` gives the source `projectId`, checkout `root` and an experiment project ID as `anchorId`.
2. Send `anchorId` to `graphit_compare_experiments`. Inspect the destination in `comparison.root`, each alternative's files and diffs from its starting commit, and the results and checks in `comparison.evidence`.
3. Call `graphit_review_adoption` with the same `anchorId`, `comparison.revision` as `revision`, and distinct change IDs from `comparison.alternatives[].files[].changes[].id` as `ids`. Inspect `review.diff` and `review.conflicts`. Only a conflict-free selection returns a `review.token`. To cancel, stop here. To change the selection, review it again.
4. Call `graphit_apply_adoption` with the unchanged review arguments and `review.token` as `token`. Check for `review.applied: true`. This updates only the original working tree, without staging, committing or pushing. If the selection is stale, refresh the comparison and review again.

Rejecting a proposed canvas leaves the branch and worktree in place. Graphit has no command to delete them or undo an adoption. If a write response is lost, inspect the projects and working trees before retrying.

## Project pins

Call `graphit_list_pins` with `projectId` to read active `pins` with their sources and revisions. Each change returns the updated active list. Confirm each change with `confirm: true` after reviewing it.

- `graphit_create_pin` takes the exact [node result](#results-notes-and-follow-ups) IDs, output and recorded attempt ID, plus `kind`, `scope` and reviewed `text`. Quick Chat replies cannot create pins. Credentials and copied sensitive values are blocked.
- `graphit_edit_pin` takes `projectId`, pin `id`, current `revision`, `kind`, `scope` and `text`. It preserves the source and advances the revision.
- `graphit_retire_pin` takes `projectId`, pin `id` and current `revision`. Retirement removes the pin from future context and cannot be undone.

Choose `objective`, `constraint`, `reference` or `decision` for `kind` and `project`, `canvas` or `node` for `scope`. Existing Quick Chat pins stay project-scoped.

## Git review and local commits

For every `graphit_git_*` tool, send `projectId` with either `canvasId` and `nodeId` for a task node or `chatId` for an open Quick Chat. Pending nodes and addition cards are unavailable. Git covers the whole chat, including before its first message. Each reply includes the target IDs and `connectionId`.

Call `graphit_git_changes` to list the target's `repositories`. As on the desktop, Git tools operate on the entire checkout even when the project is a subfolder. Additional checkouts reported by the target's completed edits require access to the corresponding projects. **All projects** also permits reported checkouts outside saved projects. Supplying an arbitrary path cannot add a checkout.

Copy the checkout's `root`, `branch` and `head` exactly, keeping any `null` values. To select a `file`, combine these fields with `path` and `group` from one of its `changes`. The same path may have both staged and unstaged changes.

| Tool | Additional arguments | Result |
| --- | --- | --- |
| `graphit_git_diff` | `file` | Returns `review` with the diff, revision, comments, eligible changes, prior acceptances and any conflict or staging options. |
| `graphit_git_history` | `file` | Returns `history` as text following renames, or an empty string if there is no history. |
| `graphit_git_comment` | `file`, `revision`, `line`, `text` | Adds a nonblank comment on an old or new line. Use its zero-based row in the full diff, counting headers. |
| `graphit_git_accept` | `file`, `revision`, `ids` | Records acceptance of pending changes and leaves the working tree and index intact. |
| `graphit_git_reject` | `file`, `revision`, `ids`, `confirm: true` | Reverts only those pending edits in the working tree. The returned review can indicate `clean: true`. There is no undo. |
| `graphit_git_stage`, `graphit_git_unstage` | `file`, `revision`, optional `hunk` | Changes the index and returns `staged: true` for stage or `staged: false` for unstage. |

Reuse the exact `file` and copy `revision` from the latest `review.revision`, including after commenting, accepting or rejecting. For `ids`, send distinct `id` strings from entries in `review.changes` that have no `accepted` flag. A `reportedEdit` marker alone cannot authorize a decision. Node reviews persist with the canvas. Closing Quick Chat discards its reviews.

Staging is independent of acceptance. When `review.staging` is present, pass a header row from `review.staging.hunks` or omit `hunk` for the entire file. **Staging the whole file can replace partial staging and include unrelated edits.** Refresh changes and read the new diff before using the opposite action.

To make a local commit on a branch, use the same target IDs throughout.

1. Call `graphit_git_commit_preview` with `request: { root, branch, head, picks: [] }` to read `preview.files`.
2. For each selected file, copy `{ path, revision }` from that list. To include only selected hunks, add `hunks` with their `line` values. Call the preview tool again with these `picks` and review the combined `preview.diff`.
3. Call `graphit_git_commit` with the unchanged `request`, the latest `preview.revision` as `revision`, a nonblank `message` and `confirm: true`. Graphit returns `commitId` and leaves other staged and working edits in place. Nothing is pushed.

If a selection is stale or an error reports that a rejection took effect, refresh `graphit_git_changes` and review the current diff or commit preview before continuing.

## Troubleshooting

- If the connection fails, check that the Graphit profile is running and copy the current URL again. Graphit saves the operating system's chosen port in `mcp-server.json` in that profile and reuses it when available. If the port is occupied, Graphit obtains a new one. Network changes can also change the address. For LAN clients, check firewall access from the local subnet.
- HTTP 401 means the bearer key is missing, incorrect or revoked. Check the header on every request.
- HTTP 403 means the address or origin check failed. Use a URL from Settings on the same machine or a directly connected IPv4 subnet. Clients that send `Origin` must use the server's own origin.
- If a target is missing, check the key's project selection and refresh `graphit_list_targets`. A closed Quick Chat is unavailable.
- If Graphit cannot read a saved `canvas.json` at startup, it leaves the file in place and omits that canvas from the client inventory. Call `graphit_get_project` with `projectId` to find healthy canvases, including closed and completed ones. Use their IDs with `graphit_get_canvas`. Snapshots in `versions` contain earlier graphs only. A complete backup of `canvas.json` can also restore saved run results and activity. See [Local storage](../README.md#local-storage) for manual recovery.

## Host integration

The [desktop host](../apps/desktop/src/mcp-host.ts) authenticates each request before passing it to the [server](../apps/desktop/src/external-mcp.ts). Its `ExternalConnection` provides a nonblank `connectionId` and a synchronous `authorize({ connectionId, tool, projectId })` callback. Graphit requires an explicit `true` for tool discovery and invocation, then checks each project before returning data. Custom hosts must return `true` from the optional `allProjects()` callback to allow `graphit_branch_result` or Git access to additional checkouts outside saved projects. Client metadata and arguments grant no access.

External clients can review canvas proposals within their grants. They cannot manage keys, answer agent approval requests or invoke internal agent tools. The `graphit_request_user_input` fallback belongs to node and Quick Chat agents. MCP authorization keys grant no additional permissions to those agents.

Run the [HTTP client checks](../apps/desktop/tests/external-mcp-http.test.mjs) and [isolated checks](../apps/desktop/tests/external-mcp.test.mjs) from the repository root. The [stdio test host](../apps/desktop/tests/external-mcp-host.mjs) always creates a temporary example profile and accepts no profile arguments.

```sh
node --test apps/desktop/tests/external-mcp-branches.test.mjs
node --test apps/desktop/tests/external-mcp-http.test.mjs apps/desktop/tests/external-mcp-git.test.mjs apps/desktop/tests/external-mcp-graph.test.mjs apps/desktop/tests/external-mcp-inputs.test.mjs apps/desktop/tests/external-mcp.test.mjs
```
