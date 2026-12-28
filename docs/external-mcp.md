# Graphit external MCP

Graphit starts a [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) MCP server when the desktop starts. It runs in the process that owns the profile and shares the desktop's saved projects and live targets. You can discover and resolve targets without starting an agent, opening Quick Chat or using an `@` mention.

## Connect to the desktop

1. In Graphit, open **Settings → MCP Server**. Copy the URL with `127.0.0.1` for a client on the same computer. For another device, copy the URL for the IPv4 network the devices share.
2. Under **Authorization Keys**, choose **Create key**. Select the projects this client may access or choose **All projects** to include current and future projects. Choose **Create key** and copy the full key before selecting **Done**. Graphit saves a digest and cannot display the secret again.
3. In the client, choose **Streamable HTTP**, paste the URL including `/mcp`, and send the header `Authorization: Bearer <key>` with every request. If the client has a bearer token field, enter only the key. Keep the key out of URLs, command history and source control.
4. Connect and run `tools/list` to see the available tools and their input schemas. A key grants access to saved graphs and project rules and allows canvas changes within its scope.

Use a separate key per client. The public key ID is the client's `connectionId` across stateless HTTP requests. Clients sharing a key share the same identity and access. To end access, revoke the matching ID under **Authorization Keys**. To change a scope, create a replacement key and revoke the old one.

**Plain HTTP leaves keys and results unencrypted in transit.** Use a trusted LAN or a protected network connection. Anyone with the [bearer key](https://www.rfc-editor.org/rfc/rfc6750#section-5) can exercise its grants. Keep the server off the public internet.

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

## Projects and canvases

Use `graphit_list_projects` to find a folder and its stable `projectId`. Use `graphit_get_project` to find a `canvasId`, including for closed tabs and completed canvases. Keep both IDs when the active tab changes.

| Tool | Arguments | Result alongside `connectionId` |
| --- | --- | --- |
| `graphit_list_projects` | `{}` | `projects` with ID, name, folder and branch when applicable |
| `graphit_get_project` | `projectId` | `project` and `canvases` summaries |
| `graphit_get_project_rules` | `projectId` | `projectId` and `rules` with path and text |
| `graphit_get_canvas` | `projectId`, `canvasId` | Saved `canvas` |
| `graphit_open_project` | `folder` | Opened `project` and `canvas` |
| `graphit_create_canvas` | `projectId`, optional `modelSettings` | New `canvas` |
| `graphit_rename_canvas` | `projectId`, `canvasId`, `title` | Updated `canvas`. Use an empty title to clear it. |
| `graphit_set_canvas_completed` | `projectId`, `canvasId`, `completed` | Updated `canvas`. Send `true` to complete it or `false` to reopen it. |

Opening an absolute local folder reuses its existing project. Only **All projects** keys can open a folder outside the library. Opening a project and creating a canvas update the desktop selection.

Canvas summaries include `projectId`, `canvasId`, display `name`, saved `title`, `completed`, `pending` and `lastInteractedAt` when available. Each single `canvas` result also contains the saved `graph` and `groups`.

## Troubleshooting

- If the connection fails, check that the Graphit profile is running and copy the current URL again. Graphit saves the operating system's chosen port in `mcp-server.json` in that profile and reuses it when available. If the port is occupied, Graphit obtains a new one. Network changes can also change the address. For LAN clients, check firewall access from the local subnet.
- HTTP 401 means the bearer key is missing, incorrect or revoked. Check the header on every request.
- HTTP 403 means the address or origin check failed. Use a URL from Settings on the same machine or a directly connected IPv4 subnet. Clients that send `Origin` must use the server's own origin.
- If a target is missing, check the key's project selection and refresh `graphit_list_targets`. A closed Quick Chat is unavailable.

## Host integration

The [desktop host](../src/mcp-host.ts) authenticates each request before passing it to the [server](../src/external-mcp.ts). Its `ExternalConnection` provides a nonblank `connectionId` and a synchronous `authorize({ connectionId, tool, projectId })` callback. Graphit requires an explicit `true` for tool discovery and invocation, then checks each project before returning data. Client metadata and arguments grant no access.

External clients cannot manage keys, answer approvals or invoke internal agent tools. The `graphit_request_user_input` fallback belongs to node and Quick Chat agents. MCP authorization keys grant no additional permissions to those agents.

Run the [HTTP client checks](../tests/external-mcp-http.test.mjs) and [isolated checks](../tests/external-mcp.test.mjs) from the repository root. The [stdio test host](../tests/external-mcp-host.mjs) always creates a temporary example profile and accepts no profile arguments.

```sh
node --test tests/external-mcp-http.test.mjs tests/external-mcp.test.mjs
```
