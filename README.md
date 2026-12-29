<img src="apps/desktop/assets/icon.svg" width="64" height="64" align="right" alt="">

# Graphit

[![All-time downloads · Download the latest Graphit release for Windows](https://img.shields.io/github/downloads/weedeej/graphit/total?label=all-time%20downloads)](https://github.com/weedeej/graphit/releases/latest "Download the latest Graphit release for Windows")

Graphit is a Windows app for running Codex tasks on a visual canvas. Give each task a node and draw arrows to show which tasks depend on each other. Graphit runs independent branches in parallel and passes their results to the next task.

**[Download for Windows](https://github.com/weedeej/graphit/releases/latest)** · [Install and update](#install-and-update) · [Get started](#get-started) · [Run from source](#run-from-source) · [MCP reference](docs/external-mcp.md)

![Graphit showing three parallel branches between Page scaffold and Page review on the Trailhead landing page canvas](docs/images/graphit-canvas.png)

In this example, **Page scaffold** has set up the Next.js project and **Trail cards** is complete. **Hero section** and **Signup form** are still running. When both finish, **Page review** gets all three results and checks the full page.

You can [ask Quick Chat to draft this canvas](#review-an-ai-canvas) or [build it by hand](#run-a-graph). Follow each agent in **Activity**, steer a running task with a message and [review its Git changes](#review-git-changes). If work stops, [resume from saved results](#stop-retry-and-resume).

## Install and update

Open the [latest GitHub release](https://github.com/weedeej/graphit/releases/latest) and expand **Assets**. Choose the download for 64-bit Windows.

- **Installer** — Run `Graphit-Setup-X.Y.Z.exe` and follow the prompts. Setup installs Graphit for your Windows account in `%LOCALAPPDATA%\Programs\Graphit`. Open **Graphit** from the Start menu.
- **Portable ZIP** — If the release offers a Windows ZIP, extract the whole archive and open `Graphit.exe`. Keep the other files and folders alongside it. Earlier releases may offer only the ZIP.

The installer and app list **ADJJ** as the publisher. Neither executable has a Windows Authenticode signature, so Windows may show an unknown publisher.

**Using Graphit 0.1.38 or earlier?** Close Graphit and run the [latest installer](https://github.com/weedeej/graphit/releases/latest) manually once. Those versions cannot read the signed update information in the release notes. Your [local profile](#local-storage) stays in place.

From 0.1.39 onward, open **Settings → Updates → Check for updates** to check the latest stable release of `weedeej/graphit` on GitHub. Graphit verifies the Ed25519 signature in the release notes before offering an update. Graphit can access public releases directly. For private releases, install GitHub CLI in its standard Windows location and sign in with an account that can access the repository.

If a newer version is available, finish or stop active work, click **Update** and confirm with **Download and update**. Graphit checks the installer's size and SHA-256 digest against the signed release information before closing the app and launching Setup.

Updating a portable copy installs Graphit in the per-user location. Both copies use the same [local profile](#local-storage).

## Get started

Graphit needs the Codex CLI for both nodes and Quick Chat. If you use an [OpenAI-compatible provider](#openai-compatible-providers), the provider handles model requests and receives the task context. The installed CLI still runs tools and manages approvals.

The first-run tour shows your step number and advances as you work. Use **Next** to read ahead without completing an action or **Previous** to go back. Neither button creates anything or starts a run. **Skip** ends the tour and keeps your work.

1. Open **Settings** in the sidebar or use the gear in the tab bar if the sidebar is hidden. Check the Codex CLI status under **Providers**. If the CLI is missing, make sure Node.js and npm are installed, run `npm install -g @openai/codex` in PowerShell and click **Check again**. The first-run tour offers two ways to connect.
   - To use Codex, click **Use Codex** when the status reads **Signed in**. If you're signed out, first run `codex login` in PowerShell, finish signing in and click **Check again**.
   - To use a provider, click **Add provider**. Enter its **Name**, **Base URL** and any required credentials. Click **Save**, then **Use** beside the saved provider. Graphit checks that it can list the provider's models. This option does not require a Codex login.
2. Click **New Project** and choose the folder where Codex should work. Graphit adds the project without creating a canvas.
3. Click **Add canvas** (**+**) beside the project. The tour opens an empty canvas.
4. Click **Add node** to create the **Start Node**, the first task in the run.
5. Give the task a **Title** and enter **Instructions**. Move focus outside both fields or click **Next** when you're ready.
6. Click **Add node** to create a second task that receives the first task's output. Choose **Next** to skip this task and go to the **Run** step. The canvas stays idle until you click **Run**.
7. If you added a second node, enter its **Title** and **Instructions**.
8. If you connected a provider, open **Model settings** in the canvas toolbar and choose the **Provider** and **Model**. Click **Run** and respond to any questions or approval requests. When the run succeeds, read the result under **Output**.
9. If the sidebar is hidden, click **Show sidebar**. Click **Quick Chat** beside the project to ask a question. You can also ask Quick Chat or any node to [create a canvas](#review-an-ai-canvas).

## Projects and canvases

If you choose a folder you've already added, Graphit returns to the existing project. Each project can have multiple saved canvases. Use **+** beside the project or in the tab row to add a canvas and edit its title to rename it.

Switch canvases by clicking a tab or a canvas in the sidebar. Tabs shrink to fit. Drag a tab to reorder it or right-click it to choose **Pin Tab** or **Unpin Tab**. Pinned tabs stay on the left. **Close Others**, **Close to the Right** and **Close All Unpinned** leave pinned tabs open. Closing a tab keeps the canvas in the sidebar and lets active runs continue.

| Shortcut | Action |
| --- | --- |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Cycle through recently used tabs forward or backward |
| `Ctrl+PageUp` / `Ctrl+PageDown` | Move left or right in tab order |
| `Ctrl+T` | Create a canvas in the active tab’s project |
| `Ctrl+W` | Close the current tab |
| `Ctrl+Shift+T` | Reopen the last tab closed in this session |

Type `@` in a node title, its instructions, Quick Chat or a steering message and select a whole canvas in the same project. The agent can check live progress and steer running nodes. When the canvas isn’t running, you can ask the agent to edit a node’s title, instructions or both. Pending nodes still need your review. If the canvas has no active run or pending nodes, you can ask the agent to add, move, remove, connect or disconnect nodes directly. Mentioning a single node or linking a snapshot in **Context** grants no live access. In Quick Chat, select the canvas in each new message that needs this access.

To [connect an external MCP client](docs/external-mcp.md), open **Settings → MCP Server** for the server URL and create a key under **Authorization Keys**.

### Model settings

Click the gear beside **Add node** in the canvas toolbar to choose a **Provider** and **Model**. When you switch back to a model, Graphit restores the supported **Reasoning**, **Speed mode** and **Cyber access** options you last used with that provider and model in this project.

Each canvas keeps its own selection. New canvases reuse your last canvas choice, even across projects, if the provider matches and the model and options are available. Otherwise Graphit tries the destination project's last canvas choice, then its Codex configuration. **Reset** in the toolbar restores the project’s Codex configuration for this canvas and clears the remembered choice for new canvases.

The **Start Node** on a blank canvas and tasks you add follow changes to the canvas model. Use the gear in a runnable node to override its settings. **Reset** on the node restores its inherited settings.

In **Settings → Default Models**, choose independent defaults for the current project.

- **Agent-Created Nodes** applies to tasks an agent proposes, even after you accept them. They follow the canvas by default. Choose **Canvas** or **Reset** to restore that behavior. A node override takes precedence until you reset that node.
- **Quick Chat** applies when you open a new chat or click **Reset** in an existing chat. An open chat keeps its own selection. Use its gear to change the model for subsequent messages in that chat. Resetting the Quick Chat default in **Settings** restores the project’s Codex configuration.

## Review an AI canvas

Ask Quick Chat or a node to draft a canvas. To try the example above, open **Quick Chat** in an empty project folder and send this request.

> Create a canvas for a Next.js landing page called Trailhead. Start by setting up the project, colors and fonts. Then build the hero section, trail cards and email signup form in parallel, each in its own node. Connect all three to a final node that reviews the page on mobile and desktop.

Open the tab marked **Pending**. Select a pulsing node and choose **Accept node** or **Reject node**. Use **Accept canvas** or **Reject canvas** to decide all remaining nodes at once.

Both choices keep the nodes and stop the pulse. Rejected nodes turn amber. Graphit skips them and any steps that depend on them. You can select a rejected node and choose **Accept node** later. Once review is complete, click **Run** to start the approved work.

## Run a graph

1. Click the **Start Node** on a fresh canvas and enter its instructions. If the canvas is empty, click **Add node** first. To start elsewhere, select a task and choose **Set as Start Node**.
2. Drag from a task's right port to empty space to create a connected task, or to the left port of an existing task. **Add node** creates a separate task unless the tour is guiding you to add a dependent second node.
3. Click **Run**. Graphit follows arrows from Start and automatically starts each approved task when its dependencies are ready. Tasks outside those paths stay idle.
4. Open **Activity** for live Codex commentary and tool actions. Select a task to see its own activity and output. Respond in Graphit if Codex asks for approval or more information.

To steer a running agent, type a message in Quick Chat or the running node’s inspector and press **Enter**. When a node receives guidance from you or another agent, Graphit saves the message and sender in the node’s log and the canvas **Activity** log. Quick Chat keeps guidance you send to its agent only until you close the chat.

Each task receives the final output of each direct parent once by default. Use **Context** to exclude a parent’s output or include an earlier ancestor’s output. Short and free-form instructions work without special wording or a handoff tool call.

Tasks along a single path run in order. To build the Trailhead example, draw arrows from **Page scaffold** to **Hero section**, **Trail cards** and **Signup form**. Connect each of those nodes to **Page review**. Graphit ignores duplicate connections.

Parallel branches can edit the same files. Each agent sees the other branches’ assignments and status. Before editing shared files, agents are asked to announce their plans in commentary, refresh peer progress with `graphit_parallel_tasks` and reread the files. The refresh includes the active handoff step, latest commentary and edits reported by Codex during this run. Connect tasks in sequence if one depends on the other's changes.

Within a node, simple tasks and closely related work stay in one thread. When a short summary can prevent repeated exploration, Codex can hand off independent remaining steps quoted from your instructions. The original thread ends before Graphit starts each step in a fresh thread with the node's permissions, provider, model and reasoning settings. Once all steps succeed, Graphit combines their results with the original thread’s output. Inspect activity and results under the same node. The canvas and its connections stay unchanged.

Quick Chat uses the same handoff process in a temporary chat. After a handoff, your next message starts a fresh thread with the previous request, confirmed guidance and combined reply for context. Select any needed canvas references again.

Codex subagents inherit the model settings of the node or Quick Chat that launched them. The **Agent-Created Nodes** default applies only to canvas tasks.

### Build on demand

In **Needs**, choose **Source** when a child only needs its parents’ edits. For **Built artifact**, the Graphit monorepo root, `apps/desktop` and the sibling planning workspace `graphit-workspace` support the exact names `main.cjs`, `preload.cjs`, `renderer.js`, `Graphit` (desktop bundle) and `Graphit.exe` (Windows package). Only `Graphit.exe` requests packaging. Graphit waits for the listed producers and shares verified outputs under `intermediate-builds` in its profile. It rechecks inputs and outputs before dispatch. These builds leave `apps/desktop/dist`, `release` and the release version unchanged.

For **Loaded capability**, use the exact name from [the node runtime registry](apps/desktop/src/runtime-capabilities.json), such as `graphit_canvas_progress`. Add new node features to the registry alongside their implementation. If the active runtime lacks a required feature, Graphit waits for the producers, restarts only the dependent node’s worker from a verified build and checks the feature before continuing the same run. The desktop and work already in progress keep running. If startup or verification fails, Graphit keeps the prior runtime and saved checkpoints. Fix the issue and click **Resume** to try again.

## Stop, retry and resume

You can close the window while a canvas or Quick Chat is working. Graphit's main process keeps authorized work running, schedules tasks and saves canvas checkpoints. If Codex needs approval or an answer, the task waits for you. Reopen Graphit to reconnect to the same run and respond.

To end work before closing the window, click **Stop** on each running canvas and **Close chat** for any active Quick Chat. Ending the Graphit process interrupts unfinished work. Completed canvas results stay saved, and stopping work doesn't undo file changes.

If a task fails, independent branches keep running and start their next tasks as they become ready. Tasks that depend on the failed task stay blocked, including joins where every other parent succeeded.

- **Resume** reuses completed tasks and completed steps within a handoff. Unfinished steps restart from the beginning, as do interrupted tasks without a handoff. Check partial edits before resuming.
- **Retry node** reruns the entire selected task using its upstream results. Graphit clears results that depended on the previous attempt. Use **Resume** to continue downstream.
- **Run** starts a fresh execution from Start.

Renaming a node preserves its saved output, progress, retry state and downstream checkpoints. Moving cards or renaming the canvas also preserves checkpoints. Changing a task's instructions, model settings or inputs, including the targets of @mentions in its title, clears its checkpoint and affected downstream results. Each node keeps its activity log when you edit or rerun it.

On a stopped run, changing the canvas or **Agent-Created Nodes** default clears checkpoints only for tasks whose inherited settings change and tasks that depend on them. **Resume** and **Retry node** use the updated settings. **Undo** restores the previous canvas choice without restoring cleared results.

## Starting folder and permissions

Each attempt starts a fresh temporary Codex CLI thread in the canvas's project folder. It inherits your Codex settings for that folder, including file permissions, network access, tools and approvals. If Codex can edit files without asking, a node can do so as soon as you click **Run**.

Quick Chat uses the same Codex permissions and approvals. Peer assignments, progress and messages provide context only. They cannot authorize new work, grant permissions or share access to another canvas.

The node's task and applicable `AGENTS.md` instructions can direct Codex to another folder if your permissions allow it. A standalone Graphit checkout needs no shared instructions. For nodes and Quick Chat started in the monorepo root or `apps/desktop`, Graphit also reads the sibling workspace’s `graphit-workspace/AGENTS.md` if present. In that case, Codex must also load a local `AGENTS.md` at the monorepo root.

### Review Git changes

Open **Git changes** in a node or Quick Chat. Graphit finds Git worktrees by looking up the project folder and the paths Codex reported editing. Each worktree shows its root, current branch and changes, including work by others. A pencil means Codex reported editing that file in this node or chat. It doesn't identify which lines Codex changed. Click a file to open its diff, then click a line number to comment. Choose **History** to see the file's commits.

Use the checkboxes to select changes that match a confirmed Codex patch from this node or chat. You can't accept or reject staged changes, unmatched edits or edits in conflicted files. If a file has both staged and unstaged changes, open it under **Unstaged** to review the matching edits. **Accept** records your decision to keep the selected edits. Choose **Reject**, then **Confirm rejection** to undo only the selected edits in the working tree. Neither action stages or unstages changes in Git. If the diff is out of date, choose **Refresh** and review it again before deciding.

On a node or Quick Chat result, choose **Try an isolated branch**. Check the starting commit (the result's recorded revision or the current `HEAD` if none was recorded). Uncommitted edits stay in the source worktree. Name the branch, describe the alternative and click **Create branch**. Review the pending canvas before running it. Reopen it to return to the same branch and worktree. Worktrees separate files without sandboxing Codex, whose permissions may allow edits elsewhere.

## Local storage

On Windows, enter `%APPDATA%\graphit-prototype` in the File Explorer address bar to open Graphit's default profile. The `library.json` file lists projects, folders, canvas IDs, open and pinned tabs, project pins and model preferences. Each `canvases\<canvas-id>\canvas.json` stores that canvas's graph, run results, progress and activity.

Graphit keeps a single local backup of the index in `library.backup.json`. Changes replace that backup without copying canvas files or their history. On startup, Graphit repairs invalid tab entries, restores a missing or damaged index from a usable backup and checks for saved canvases missing from the index. Recovered canvases appear in the sidebar. Look under **Completed** for canvases marked done.

If both index copies are lost, Graphit groups readable canvases by their saved project IDs. Open a recovered canvas and click **Choose folder** to reconnect its project to the original folder before running it. Canvas files alone cannot restore projects without canvases, project pins, preferences or tab order. Back up your profile separately to protect against drive loss. Keep copies private because they may contain local paths, instructions and results.

When upgrading from a version that predates the library, Graphit imports `workspace.json` and `graph.json` once and leaves them and the old `versions` folder intact. If a `canvas.json` file is missing or damaged, Graphit skips that canvas at startup and keeps its indexed ID so you can restore it later. Other canvases remain available.

On linked canvases, Graphit clears results that depended on the unavailable canvas. After restoring the source, click **Resume** to rerun the affected tasks and reuse independent results. If no progress remains, click **Run**.

A valid backup of the complete `canvas.json` file can restore the graph, results and activity saved at the time of the backup.

1. Let all work finish or stop it. Close the window and wait for Graphit to exit.
2. Copy the affected canvas folder to a safe location, including the damaged file and its `versions` folder if present.
3. Restore the backed-up file to its original path, `canvases\<canvas-id>\canvas.json`. Keep the original canvas and project IDs.
4. Reopen Graphit and select the restored canvas in the sidebar.

The `versions` folder beside `canvas.json` holds earlier graph snapshots. If you have only a snapshot, you can use its nodes, instructions and connections to rebuild the graph on a new canvas. A snapshot cannot replace `canvas.json` or recover run results, progress or activity.

## Run from source

The [desktop app](apps/desktop/) is an npm workspace. Its [source](apps/desktop/src/), [tests](apps/desktop/tests/) and [scripts](apps/desktop/scripts/) are in this repository. You can build the app from a single checkout.

Install Node.js 22.12.0 or later with npm. Open PowerShell in the monorepo root, where [package.json](package.json) and [package-lock.json](package-lock.json) are located. Run `npm ci` to install the workspace dependencies.

- Run `npm start` to build and launch the desktop app from source.
- On Windows, run `npm run build` and then `npm run package` to create a package. The build writes to `apps/desktop/dist/`. The package command uses that build to create `release/Graphit/Graphit.exe`.

The [build script](apps/desktop/scripts/build.mjs) copies [apps/desktop/assets/icon.svg](apps/desktop/assets/icon.svg) into `apps/desktop/dist/`. The [packaging script](apps/desktop/scripts/package.mjs) renders the SVG at multiple sizes and embeds the icons in `Graphit.exe`.

If Windows has locked the running app, packaging leaves that build untouched and creates a separate folder under `release`. The command prints the full path to the new executable. Let all work finish or stop it, close the window and wait for the running build to exit before opening the new one.

To create a Windows installer, pass the absolute path of the folder containing the packaged `Graphit.exe` to `npm run installer`. For the default package folder, run the following in PowerShell.

```powershell
npm run installer -- (Resolve-Path .\release\Graphit).Path
```

If packaging printed a different folder, use that folder instead. The [installer script](apps/desktop/scripts/installer.mjs) downloads and verifies the NSIS compiler and writes `release/Graphit-Setup-X.Y.Z.exe`.

## OpenAI-compatible providers

Choose a provider that supports OpenAI model listing (`GET /models`) and the Responses API (`POST /responses`) with streaming, tool calls and structured results for runnable nodes.

1. Open **Settings** in the sidebar or use the gear in the tab bar when the sidebar is hidden. **Providers** shows the Codex CLI status and saved providers.
2. Choose **Add provider**. Enter a name and the API base URL without the `/responses` suffix.
3. For Bearer authentication, enter the key in **API key**. If your provider expects the key in a header such as `X-API-Key`, leave **API key** blank and use **Add header** to enter the header name and its full value. Graphit sends these credentials for model discovery and model requests. Click **Save**. During the tour, click **Use** beside the saved provider.
4. Choose the saved **Provider** and a **Model** from its list in the canvas toolbar, a node, Quick Chat or **Settings → Default Models**. Switching providers or editing the selected provider keeps your Quick Chat draft and conversation. When you next send a message, the selected provider receives previous messages, confirmed guidance and replies for context.

Click a provider in **Settings** to edit or delete it. Graphit encrypts saved keys and header values locally and keeps them separate from canvases. Leave a saved value blank to keep it. Use **Clear saved API key** or **Remove header** to remove credentials. If the URL’s origin changes, re-enter or remove saved credentials.

To use a provider defined in `~/.codex/config.toml`, choose **Named Codex provider**, enter its provider ID, click **List models** and select a model. Codex’s catalog can show built-in models for providers configured only in Codex. To fetch the provider’s live `/models` list, add it under **Settings → Providers** and select the saved provider in **Model settings**. Choosing **Default (Codex config)** in a node or chat explicitly selects the project’s Codex configuration. Use **Reset** to return to the applicable canvas or project default.
