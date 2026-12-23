# Graphit prototype

Open [Graphit.exe](release/Graphit/Graphit.exe) on Windows. Graphit uses your existing Codex CLI login. If needed, run `codex login` in PowerShell.

## Run a graph

1. Try the example or open the menu beside the graph title and choose **New graph**.
2. Click **Add node** and enter the task in the node's instructions. Drag from a node's right port to the next node's left port to pass its result along.
3. Keep **Read-only** for analysis. **Workspace write** lets Codex change files in the sibling `graphit` checkout.
4. Click **Run**. Follow the highlights and click any node to inspect its output. **Stop** ends the run. It does not undo earlier file changes.

Graphit saves your current graph locally in `%APPDATA%\graphit-prototype\graph.json`. Run output is temporary.

## How the workspace link works

Graphit starts a fresh Codex CLI thread for each node in the sibling `graphit` checkout, where Codex loads the local workspace instructions. Nodes run in dependency order. Each receives the results of its upstream nodes. A failed step stops the run.

## Run from source

From the `graphit-prototype` checkout, run `npm ci` and then `npm start`. To rebuild the Windows app, run `npm run build` followed by `npm run package`.
