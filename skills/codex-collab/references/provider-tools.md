# Calling a provider directly

Use a direct call for a second opinion, a bounded edit or a follow-up with one provider. For work another client must discover, claim or independently approve, use a shared `task_id` and its [handoff protocol](collab-protocol.md). Starting a provider session does not create a shared task.

## Choose a tool your connection offers

Check `tools/list` for the current connection. A host may add a server prefix to tool names. Examples below use the names returned by the bridge and the `params` object of MCP `tools/call`. Substitute the real workspace and returned IDs.

| Connection | Codex provider | Antigravity ACP provider |
| --- | --- | --- |
| `--client antigravity` | Direct and background | — |
| `--client codex` | — | Background |
| `--client dsh` or `--client workbuddy` | Direct and background | Background |

All four identity connections expose shared tasks. The legacy server with no arguments exposes Codex provider tools, and `--backend antigravity` exposes Antigravity provider tools. Both also expose workspace tools. DSH and WorkBuddy can pick up shared assignments in their own host conversations.

## Short Codex calls

1. Check `codex_ping` with `{}`. Inspect `auth_ready` as well as `ok`. If choosing a model, select `model` and `reasoning_effort` from the local `model_options` for that model. The bundled catalog can differ from account access. Omitting both uses CLI defaults on the first turn.
2. For a read-only discussion, give the absolute workspace and a concrete question. Optional `context_files` must identify existing files relative to the workspace. Save the returned Codex `session_id` (a UUID) for follow-ups in the same workspace.

```json
{"name":"codex_discuss","arguments":{"workspace_path":"/absolute/path/to/project","prompt":"Which boundary case in the parser lacks a test? Cite the source file."}}
```

3. For edits, inspect the workspace first. A Git worktree starts at a committed revision. Put the file scope and test command in `task_brief`. Use the same `task_slug`, original `workspace_path` and returned `session_id` for rework.

```json
{"name":"codex_delegate_task","arguments":{"workspace_path":"/absolute/path/to/project","task_slug":"parser-empty-test","use_worktree":true,"task_brief":"Add one empty-input regression test under test/. Run the parser tests and report the command and result."}}
```

4. Read `worktree_path`, `branch_name`, `changed_files` and `codex_summary`. Inspect the returned worktree and run the stated tests. Use `codex_manage_worktrees` with `action: "diff"` and that slug to inspect changes. The caller handles commits and merges. After the worktree is clean and its HEAD is merged into the workspace HEAD, use `action: "cleanup"` with the slug and check `removed`. For a second opinion on a patch use the [review procedure](../../codex-review/SKILL.md).

In a plain directory, read-only discussion works. For direct writes explain which original directory will change and explicitly set `use_worktree: false`. With no Git, `change_tracking: "unavailable"` and an empty `changed_files` can accompany successful edits. For isolated development, follow the [workspace baseline steps](collab-protocol.md).

Codex discussion, delegation, diff review, background start and background send accept the optional model fields. A follow-up inherits previous requested settings unless overridden. Quote `model_settings.requested` as the request and `model_settings.observed` as the CLI observation. A null observation means the actual settings could not be verified.

## Background turns and recovery

Use `codex_start` or `antigravity_start` for a durable turn. The default `kind` is `discuss`. Use `delegate` for a write task in a Git worktree with a starting commit. Replace the example request ID with a unique ID for each new turn. Retry the same input with its original ID.

```json
{"name":"codex_start","arguments":{"workspace_path":"/absolute/path/to/project","kind":"delegate","request_id":"parser-empty-01","task":"Add the missing empty-input regression test under test/. Report the test command and result."}}
```

Save the **outer** bridge `session_id` (32 hex characters), the `request_id` and the returned event `cursor` for each request. For example, substitute the actual session below. Use `cursor: 0` for the first read, then use the cursor just returned.

```json
{"name":"codex_wait","arguments":{"session_id":"0123456789abcdef0123456789abcdef","request_id":"parser-empty-01","cursor":0,"timeout_ms":25000}}
```

| Situation | Action |
| --- | --- |
| Follow-up or rework | Call the same provider's `*_send` with the bridge session ID, a fresh request ID and `task`. It queues behind earlier turns. Codex also accepts `kind` and model overrides on send. An omitted `kind` uses the initial turn's kind. Antigravity send takes only those three required fields. |
| MCP connection dropped | Reconnect to the same backend and state directory. Resume `*_wait` with the saved IDs and cursor. If `events_truncated` is true, rely on the current snapshot and disclose any missing history. |
| Work stopped or failed | `*_cancel` addresses one request. Poll `*_wait` until `succeeded`, `failed` or `aborted`. Read `result` or `error` and inspect any preserved worktree. For `WORKER_INTERRUPTED`, inspect partial edits before starting a new session. |
| Antigravity login required | For `AGY_AUTH_REQUIRED`, call `antigravity_ping` with `{}` and give the operator the returned `agy_bin`, `profile_dir` and `login_args`. The worker uses a separate ACP profile. |
| Antigravity `needs_input` | Read the operation, paths and any input preview. Use `antigravity_reply` with the current `session_id`, `request_id`, `needs_input.input_id` (as `input_id`) and `decision`. Use `allow_once` only after the user explicitly approves that operation. Use `reject` to deny it. Refresh stale prompts with `antigravity_wait`. |

Antigravity uses plan mode for discussion. For a review, give it the scoped patch or the commit and review criteria in a discussion turn. Its reply is prose. The structured diff-verdict tool is `codex_review_diff`. For shared-task approval, the assigned reviewer follows the shared protocol against the submitted commit.
