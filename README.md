# codex-bridge-Antigravity

A local MCP bridge for **Codex, Antigravity, DeepSeek Harness (DSH), and WorkBuddy**. Start a Git task from any connected client, hand it to another client without restating the brief, and review the exact commit before merging. Shared tasks use dedicated Git worktrees.

## Give this to your agent

> Open the bridge's **Agent quick start** from its MCP resources (or read `skills/codex-collab/SKILL.md` in the installed package). Check which identity and tools this connection exposes. In the project I specify, read my assigned task, follow its acceptance criteria and report what you observed.

The [agent quick start](skills/codex-collab/SKILL.md) links to runnable [shared-task calls by role](skills/codex-collab/references/collab-protocol.md), [direct model sessions](skills/codex-collab/references/provider-tools.md) and [UI checks using the receiving agent's own Computer Use](skills/codex-collab/references/computer-use.md). On clients with MCP resource support, use `resources/list` and read a listed URI with `resources/read`. The same files ship in the package for hosts that only expose MCP tools and can read local files.

## Starting from a folder

Read-only Codex discussion works in an ordinary folder. Before delegating edits, call `collab_workspace_inspect` with the absolute `workspace_path`.

| What the check finds | How to proceed |
| --- | --- |
| An ordinary folder | For a single writer, explain that edits go straight into the original folder and use `codex_delegate_task` with `use_worktree: false`. For isolated development, preview a local baseline as described below. |
| A repository with no commits | Review the files and index in that repository and make its initial commit. Then run the check again. |
| An existing repository or a subfolder inside it | Check the reported repository root and starting commit. A new worktree starts from committed files. Review pending edits if the worker needs them. |

To start a local repository, pass an explicit list of relative filenames to `collab_workspace_baseline` with `action: "preview"`. Show the workspace and the exact selection to the user. After the user approves, call the same tool with `action: "create"`, the same files and the returned `preview_id`. If the selected contents change, preview them again. The tool creates the first commit locally. GitHub and a remote are optional. Existing repositories, including those found in a parent folder, keep their own staging and commit workflow.

The candidate list shows up to 100 names. Select up to 256 regular files for the initial commit. The preview uses project `.gitignore` rules and skips common credentials and build outputs. It runs with isolated Git settings. For projects that depend on a personal ignore file or Git LFS filters, initialize the repository with your usual Git setup before delegating.

For a new project, pass `files: []` in both steps to approve an empty initial commit. The first worker can then create source files in its isolated worktree. Once the baseline is ready, use `collab_task_create` or start a background development task.

## Shared tasks

Each task records its lead, implementer, reviewer, acceptance criteria, progress, and test results. Each client connects with its own identity. They share task state on one machine and can resume from the same task ID after a restart.

1. Create a task with `collab_task_create`. Provide the absolute Git workspace path, a task ID, a brief, and acceptance criteria. The bridge pins the current Git commit as the starting point.
2. The lead uses `collab_task_update` with `assign` to delegate implementation or `handoff` to transfer the lead. Each update uses the latest `expected_revision`. After a conflict, read the task again before retrying.
3. The implementer finds work with `collab_task_list` and `role: "implementer"`, then uses `collab_task_checkout` to get the task worktree. Run the tests, commit the changes, and use `submit` to record the commit, test results, and reviewer.
4. The reviewer finds pending reviews with `role: "reviewer"`, reads the pinned patch with `collab_task_diff`, and records `approve` or `request_changes` against that commit. The reviewer must be a client that was never assigned implementation for this task. The user merges the approved commit.

Use `collab_task_wait` to follow handoffs, progress, submissions, and reviews. Pass the last seen revision as `after_revision`, or use `0` to replay the history. Each response returns up to 50 events in order. Resume with its `cursor`, and fetch the next page immediately if `has_more` is true. A call can wait up to 25 seconds for the next change. WorkBuddy picks up work in an open conversation.

In version 0.5, workers acknowledge assignments and report blockers. A lead can split parallel work into dependent tasks, require a machine check of the submitted commit and record the branch where the user merged it. The task summary reports elapsed time, rework and recorded human interventions. See the [pilot guide](docs/pilot.md) for the tool arguments and acceptance procedure.

## Install

Use Node.js 20+ and Git. Install and sign in to Codex CLI or Antigravity CLI if you intend to run their background tasks.

Download the package and SHA256SUMS from the [v0.5.0 release](https://github.com/shmiss/codex-bridge-Antigravity/releases/tag/v0.5.0). On macOS, run the following from the download directory before extracting the package to a permanent location.

```sh
shasum -a 256 -c SHA256SUMS
tar -xzf dsh-multi-agent-bridge-0.5.0.tgz
cd package
```

To install from the matching source instead, check out the release tag.

```sh
git clone --branch v0.5.0 https://github.com/shmiss/codex-bridge-Antigravity.git
cd codex-bridge-Antigravity
```

| Client | Setup |
| --- | --- |
| **Antigravity** | Run `./scripts/install.sh`, then refresh the plugin or start a new conversation. Find the MCP tools under **Customizations → Installed → codex-bridge**. |
| **Codex** | Run `node scripts/client-config.mjs codex`. Add the generated `multi_agent_bridge` entry to your Codex MCP configuration and start a new conversation. |
| **DeepSeek Harness** | Run `npm pack --ignore-scripts` and install `dsh-multi-agent-bridge-0.5.0.tgz` as a third-party plugin in DSH `0.2.2-rc.5`. For an existing local MCP setup, `node scripts/client-config.mjs dsh` generates a Cordis patch. |
| **WorkBuddy** | Run `node scripts/client-config.mjs workbuddy`. Add the generated JSON as a custom stdio MCP connection, enable the tools, and open a conversation. |

The configuration generator prints the configuration for the current checkout. Use the same Git repository or a linked worktree across clients. The bridge stores shared records and worktrees in `~/.codex-bridge/collaboration-v1/` by default. Set the same absolute `CODEX_BRIDGE_COLLAB_DIR` in each client to use another location. The client identity comes from the launch configuration and assumes a single trusted local user.

The Antigravity installer updates the plugin directory at `~/.gemini/config/plugins/codex-bridge/`. It can be rerun and accepts absolute paths in `CODEX_BRIDGE_NODE_BIN` and `CODEX_BRIDGE_CODEX_BIN`. It does not edit Antigravity's global `config.json`.

## Background delegation

The bridge also supports direct Codex and Antigravity delegation alongside the shared task workflow.

| Codex tool | Use |
| --- | --- |
| `codex_ping` | Check the local CLI, login, Git, and built-in model list. |
| `codex_discuss` | Discuss a plan or code in a read-only session and resume it by ID. |
| `codex_delegate_task` | Run a development task in an isolated worktree by default. |
| `codex_review_diff` | Review staged, uncommitted, or branch changes in read-only mode. |
| `codex_manage_worktrees` | List or inspect worktrees and remove clean, merged worktrees created by direct Codex delegation. |
| `codex_start`, `codex_send`, `codex_wait`, `codex_cancel` | Start a background task, queue a follow-up, read progress, or request cancellation. |

Start a background task with an absolute `workspace_path`, a `task`, and a unique `request_id`. The default `kind` is `discuss`. Use `delegate` for implementation in a Git worktree. Keep the returned `session_id` and `request_id` so you can poll after reconnecting. Retry the same request with the same ID and input. Follow-ups run after the current turn finishes. When cancelling, poll for the final status before using the worktree.

On Codex discussion, development, review, start and follow-up calls, pass `model` and `reasoning_effort` to override the local defaults. Use `codex_ping` to inspect the installed CLI's catalog. Turn results distinguish requested settings from CLI-observed settings. An unavailable observation is returned as `null`.

The default Codex turn timeout is ten minutes. Set `CODEX_BRIDGE_TIMEOUT_MS` to change it, or set an absolute `CODEX_BRIDGE_STATE_DIR` to relocate the direct-delegation state. The default directory is `~/.gemini/antigravity/scratch/.codex-bridge-state/`. Worktrees from direct Codex delegation usually live under the project's `.codex-worktrees/` directory. Use a Git ignore rule for that directory if you use direct delegation.

### Antigravity CLI as a worker

Sign in to the bridge's isolated Antigravity CLI profile before delegating to it.

```sh
node server/antigravity-login.mjs
```

Use `antigravity_ping` to check the binary and profile. Set `CODEX_BRIDGE_AGY_BIN` or `CODEX_BRIDGE_AGY_PROFILE_DIR` to use a different executable or profile path. If you only need the standalone reverse bridge in Codex, register it separately.

```sh
codex mcp add antigravity_bridge -- "$(command -v node)" "$PWD/server/index.mjs" --backend antigravity
```

Use `antigravity_start`, `antigravity_send`, `antigravity_wait`, and `antigravity_cancel` for background tasks. Discussion uses plan mode. Implementation uses an isolated Git worktree. When a turn returns `needs_input`, use `antigravity_reply` with the exact input ID and the user's decision for that operation.

## Verification status

The automated suite exercises four MCP identities in real temporary Git repositories. In the pilot, a signed-in Codex model read a shared brief and implemented a test in its assigned worktree. The reviewer test client checked the submitted SHA, both tests passed, and the lead recorded the local merge and archived the task. DSH and WorkBuddy's bundled worker both discovered the bridge tools. Authenticated four-desktop delivery remains pending. See the [host results and measured pilot run](docs/acceptance.md).

```sh
npm test
node test/verify-installed.mjs
node test/verify-installed.mjs --reverse
```

Run these source-checkout tests after installing the matching plugin build in a test profile. The [pilot guide](docs/pilot.md) covers release installation, host-specific verification and troubleshooting. The packaged diagnostic can be run with `node scripts/doctor.mjs antigravity`.

## License

[MIT](LICENSE)
