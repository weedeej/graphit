# Graphit prototype

Open [Graphit.exe](release/Graphit/Graphit.exe) on Windows. Graphit uses your existing Codex CLI login. If needed, run `codex login` in PowerShell.

## Run a graph

1. Click the current workspace name in the top bar and choose a folder in the Windows folder picker.
2. Try the example or open the menu beside the graph title and choose **New graph**.
3. Click **Add node** and enter the task in the node's instructions. Drag from a node's right port to the next node's left port to pass its result along.
4. Click **Run**. If Codex asks for approval or more information, respond in Graphit.
5. Follow the highlights and click any node to inspect its output. **Stop** ends the run. It does not undo earlier file changes.

Graphit saves your current graph locally in `%APPDATA%\graphit-prototype\graph.json`. Before saving a changed canvas, Graphit copies the previous graph to `%APPDATA%\graphit-prototype\versions\` with a UTC timestamp in the filename. Run output is temporary.

To restore a snapshot, close Graphit and back up `graph.json`. Copy the snapshot from `versions` into the parent folder as `graph.json`, then reopen Graphit.

## Starting folder and permissions

Graphit initially uses `graphit-prototype` and remembers your last folder in your local app profile. Switching folders keeps your graph.

Each node starts a fresh Codex CLI thread in the selected folder and inherits your Codex settings for that folder, including file permissions, network access, tools and approvals. These settings replace Graphit's **Read-only** and **File write** selector. If Codex can edit files without asking, a node can do so as soon as you click **Run**.

The node's task and applicable `AGENTS.md` instructions can direct Codex to another folder if your permissions allow it. For example, when a node starts in `graphit`, the shared Graphit rules direct Codex to make desktop app changes in `graphit-prototype`, where the local prototype instructions also apply.

Nodes run in dependency order. Each receives the results of its upstream nodes. A failed step stops the run.

## Run from source

From the `graphit-prototype` checkout, run `npm ci` and then `npm start`. To rebuild the Windows app, run `npm run build` followed by `npm run package`.

If Windows has locked the running app, packaging leaves that build untouched and creates a separate folder under `release`. The command prints the full path to the new executable. Close the running app before opening the new build.
