# Graphit prototype

Open [Graphit.exe](release/Graphit/Graphit.exe) on Windows. Graphit uses your existing Codex CLI login. If needed, run `codex login` in PowerShell.

## Run a graph

1. Try the example or open the menu beside the graph title and choose **New graph**.
2. Click **Add node** and enter the task in the node's instructions. Drag from a node's right port to the next node's left port to pass its result along.
3. **Read-only** is the default. Choose **Workspace write** to let Codex edit the app in the `graphit-prototype` checkout.
4. Click **Run**. Follow the highlights and click any node to inspect its output. **Stop** ends the run. It does not undo earlier file changes.

Graphit saves your current graph locally in `%APPDATA%\graphit-prototype\graph.json`. Run output is temporary.

## How the workspace link works

Graphit starts each node in a fresh Codex CLI thread in `graphit-prototype`. Each thread receives the local prototype instructions and the shared Graphit rules. The sibling `graphit` repository stays read-only.

Nodes run in dependency order. Each receives the results of its upstream nodes. A failed step stops the run.

## Run from source

From the `graphit-prototype` checkout, run `npm ci` and then `npm start`. To rebuild the Windows app, run `npm run build` followed by `npm run package`.

If Windows has locked the running app, packaging leaves that build untouched and creates a separate folder under `release`. The command prints the full path to the new executable. Close the running app before opening the new build.
