# Graphit external MCP

**No live desktop connection configuration is enabled yet.** The [stdio test host](../tests/external-mcp-host.mjs) creates a temporary example profile for each launch. It never loads saved user projects and accepts no command-line profile options. Discovery requires no running agent, Quick Chat or `@` mention.

## Try an independent client

In a stdio MCP client, use `node` as the command and the absolute path to `tests/external-mcp-host.mjs` as its only argument. To see the tools and resolve an example node, run this in PowerShell from the repository root with dependencies installed.

```powershell
@'
import { resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const client = new Client({ name: 'external-client', version: 'test' })
const host = resolve('tests/external-mcp-host.mjs')
await client.connect(new StdioClientTransport({ command: process.execPath, args: [host] }))
try {
  console.log((await client.listTools()).tools.map(tool => tool.name))
  const list = await client.callTool({ name: 'graphit_list_targets', arguments: {} })
  if (list.isError) throw new Error(list.content[0].text)
  const { projectId, canvasId, nodeId } = list.structuredContent.nodes[0]
  const result = await client.callTool({
    name: 'graphit_resolve_target', arguments: { projectId, canvasId, nodeId },
  })
  console.log(result.isError ? result.content : result.structuredContent)
} finally {
  await client.close()
}
'@ | node --input-type=module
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

## Host integration

The host creates a read-only [server](../src/external-mcp.ts) per connection with `createExternalMcpServer(application.external, connection)` and supplies its transport. The host's `ExternalConnection` provides a nonblank `connectionId` and a synchronous `authorize({ connectionId, tool, projectId })` callback. Graphit requires an explicit `true` for tool discovery and invocation, then checks each project before returning data. Client metadata and arguments grant no access.

Run the [isolated checks](../tests/external-mcp.test.mjs) from the repository root.

```sh
node tests/external-mcp.test.mjs
```
