# Graphit prototype

Open [Graphit.exe](release/Graphit/Graphit.exe) on Windows. Graphit uses your existing Codex CLI login. If needed, run `codex login` in PowerShell.

## Projects and canvases

Click **New Project** and choose a folder. Choosing a folder you've already opened returns to its project. Each project can have multiple saved canvases. Use **+** beside the project or in the tab row to add a canvas and edit its title to rename it.

Switch canvases by clicking a tab or a canvas in the sidebar. Closing a tab leaves the saved canvas in the sidebar. Each canvas keeps its graph, results and activity.

Type `@` in a node title, its instructions or Quick Chat and select a canvas. The agent can check live progress on that canvas and steer its running nodes. In Quick Chat, select the canvas in each message that needs this access.

Click the gear in the header of Quick Chat or a runnable node to choose **Model**, **Reasoning**, **Speed mode** and **Cyber access**. Codex supplies the available choices and defaults for the project. Graphit saves each node's settings with its canvas. Quick Chat keeps its settings until you close the chat.

## Run a graph

1. Click the **Start Node** on a fresh canvas and enter its instructions. To start elsewhere, select a task and choose **Set as Start Node**.
2. Drag from a task's right port to empty space to create a connected task, or to the left port of an existing task. **Add node** creates a separate task.
3. Click **Run**. Graphit follows arrows from Start. Tasks outside those paths stay idle. Each task receives its upstream results.
4. Open **Activity** for live Codex commentary and tool actions. Select a task to see its own activity and output. Respond in Graphit if Codex asks for approval or more information.

To steer a running agent, type a message in Quick Chat or the running node’s inspector and press **Enter**. When a node receives guidance from you or another agent, Graphit saves the message and sender in the node’s log and the canvas **Activity** log. Quick Chat keeps guidance you send to its agent only until you close the chat.

Tasks along a single path run in order. If **Plan** connects to both **Write code** and **Write docs**, the two branches can run together. If both connect to **Review**, it waits until both finish. A second arrow from **Plan** to **Write code** would duplicate an existing connection, so Graphit ignores it.

Parallel tasks share a project folder. Codex receives context about peer tasks, but simultaneous edits to the same files can conflict. Connect tasks in sequence if one depends on the other's changes.

## Stop, retry and resume

**Stop** interrupts active tasks. Closing Graphit also interrupts them. Completed results survive reopening, and neither action undoes file changes. If a task fails, Graphit stops starting new tasks while branches already in progress can finish.

- **Resume** reuses completed checkpoints and runs unfinished tasks. An interrupted task starts again from its beginning, so check any partial edits before resuming.
- **Retry node** reruns just the selected task using its upstream results. Graphit clears results that depended on the previous attempt. Use **Resume** to continue downstream.
- **Run** starts a fresh execution from Start.

Editing a task's title, instructions, model settings or reachable inputs clears its checkpoint and affected downstream results. Moving cards or renaming the canvas preserves checkpoints. Each node keeps its activity log when you edit or rerun it.

## Starting folder and permissions

Each attempt starts a fresh temporary Codex CLI thread in the canvas's project folder. It inherits your Codex settings for that folder, including file permissions, network access, tools and approvals. If Codex can edit files without asking, a node can do so as soon as you click **Run**.

The node's task and applicable `AGENTS.md` instructions can direct Codex to another folder if your permissions allow it. For example, when a node starts in `graphit`, the shared Graphit rules direct Codex to make desktop app changes in `graphit-prototype`, where the local prototype instructions also apply.

## Local storage

Graphit stores the project list and tabs in `%APPDATA%\graphit-prototype\library.json`. Each `canvases\<canvas-id>\canvas.json` contains the graph, progress and activity for that canvas. Upgrading imports the previous `workspace.json` and `graph.json` once and leaves them and the old `versions` folder intact.

The `versions` folder beside each `canvas.json` holds previous graph snapshots. To restore one, close Graphit and back up the canvas folder. Replace only the `graph` property in `canvas.json` with the snapshot's contents, set `progress` and `activity` to `[]`, then reopen Graphit.

## Run from source

From the `graphit-prototype` checkout, run `npm ci` and then `npm start`. To rebuild the Windows app, run `npm run build` followed by `npm run package`.

If Windows has locked the running app, packaging leaves that build untouched and creates a separate folder under `release`. The command prints the full path to the new executable. Close the running app before opening the new build.

## OpenAI-compatible providers

Graphit uses the installed Codex CLI. Choose an endpoint that supports the OpenAI Responses API, streaming, tool calls and structured results for runnable nodes. Chat Completions-only endpoints are unsupported. The selected provider receives task context. Codex continues to handle tools and approvals.

1. Open **Settings** from the gear at the right end of the tab bar and choose **Add provider**.
2. Enter a name, the API base URL (for example, `http://127.0.0.1:1234/v1`, without `/responses`), a model ID and an API key if required. Click **Save**.
3. Open **Model settings** in a node or Quick Chat and choose the saved **Provider**. Leave **Model ID** blank to use the provider’s saved model or enter an override. Start a new Quick Chat to switch providers after sending a message.

Click a provider in **Settings** to edit or delete it. Graphit encrypts saved keys locally and keeps them separate from canvases. Leave the key blank when editing to keep it, or select **Clear saved API key** to remove it. Changing the URL’s origin requires entering a new key or clearing the saved one.

To use a provider already defined in `~/.codex/config.toml`, choose **Named Codex provider** and enter its provider ID and model ID. **Default (Codex config)** restores the project’s usual provider.
