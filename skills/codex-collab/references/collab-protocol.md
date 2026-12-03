# Shared task runbook for agents

Use this workflow when multiple clients need the same brief, worktree, reviewed commit and delivery record. Each participant connects under its own configured identity (`antigravity`, `codex`, `dsh` or `workbuddy`). A rotating lead can be any of the four. Participants need the same local Git repository or linked worktrees and the same collaboration storage directory.

The JSON blocks are MCP `tools/call` params. In a host with named tools, select `name` and pass only `arguments`. The example uses Antigravity as lead, Codex as implementer and WorkBuddy as reviewer. Replace the absolute path, task ID, example commit, test observations and target branch with real values. For `collab_task_update` and `collab_task_deliver`, pass the integer `revision` from the last response or a fresh `collab_task_get` as `expected_revision`. The numbers below illustrate one uninterrupted run.

## 1. Lead — inspect, create, assign

```json
{"name":"collab_workspace_inspect","arguments":{"workspace_path":"/absolute/path/to/project"}}
```

| Returned state | Next step |
| --- | --- |
| `git_repository` | Check `repository_root`, `repository_scope`, `base_commit` and pending changes. Worktrees start at committed HEAD. If a subdirectory is part of a larger repository, specify the allowed files in the brief. |
| `plain_directory` | For shared work, call `collab_workspace_baseline` with `action: "preview"` and the exact relative `files`. Show the user the directory and selection. After approval, call `action: "create"` with the same selection and the returned `preview_id`. Changed contents need a fresh preview. An empty list creates an empty starting commit. For a single writer editing in place, see the [skill entry](../SKILL.md). |
| `unborn_repository` | Use the existing repository's normal initial-commit workflow. Inspect again once the intended files have been committed. |

```json
{"name":"collab_task_create","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case","brief":"Add one regression test for an empty input to the parser. Limit edits to the existing test suite.","acceptance":"The test asserts the documented empty-input result. Run the relevant tests and report the command and result.","required_check":"git-diff-check"}}
```

The response contains `status: "ready"`, a task ID, revision and base commit. Reuse the same ID and creation inputs on retry. The example selects a machine check for patch whitespace. For a supported Node project on macOS with Node 22.8+, `node-test-macos` runs the tests from the committed source in a sandbox. Choose the required check at creation.

```json
{"name":"collab_task_update","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case","expected_revision":1,"action":"assign","agent":"codex","note":"Implement the empty-input test in the assigned worktree."}}
```

Watch `attention.state` for the receipt. A new assignment starts at `awaiting_acknowledgement`. DSH and WorkBuddy can pick up work in an open client conversation. Codex and Antigravity can also use a separately started implementation watcher. See [pickup options](../../../docs/pilot.md#follow-assignments-and-compare-outcomes).

## 2. Implementer — claim, edit, submit

```json
{"name":"collab_task_list","arguments":{"workspace_path":"/absolute/path/to/project","role":"implementer"}}
```

```json
{"name":"collab_task_get","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case"}}
```

Read the brief, acceptance criteria and current owner. In a manual session, acknowledge a pending assignment before editing.

```json
{"name":"collab_task_update","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case","expected_revision":2,"action":"acknowledge","note":"Accepted the test task."}}
```

```json
{"name":"collab_task_checkout","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case"}}
```

Use the returned `worktree_path` for edits, tests and the commit. Record `branch_name` for the handoff. Send a progress update when the lead needs an observation.

```json
{"name":"collab_task_update","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case","expected_revision":3,"action":"progress","note":"Located the existing parser test suite and the empty-input contract."}}
```

Run the project's actual tests, inspect the diff and commit the intended files in the task worktree. Obtain the full SHA with `git rev-parse HEAD` and confirm `git status --porcelain=v1 --untracked-files=all` returns no entries. Choose a reviewer who has never been assigned implementation on this task. In the next call, `agent` is that reviewer. Replace the illustrative test evidence with the observed result or the specific reason tests could not run.

```json
{"name":"collab_task_update","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case","expected_revision":4,"action":"submit","agent":"workbuddy","commit":"0123456789abcdef0123456789abcdef01234567","note":"Added the empty-input regression test.","test_evidence":"node --test test/parser.test.mjs exited 0 with 2 passing tests."}}
```

Submission checks that the clean worktree HEAD matches the SHA, descends from its pinned base and contains a new commit. Save `submission.commit` for review.

## 3. Reviewer — check the exact submission

Find your queue with `collab_task_list` and `role: "reviewer"`. Read `collab_task_get` for the brief and the submitted SHA.

```json
{"name":"collab_task_update","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case","expected_revision":5,"action":"acknowledge","note":"Reviewing the submitted parser test."}}
```

```json
{"name":"collab_task_diff","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case"}}
```

Check the diff's `commit` against `submission.commit`. Inspect whether the assertion exercises the requested behavior. Verify meaningful behavior on that same revision and distinguish your observations from the implementer's report. The reviewer or lead can run the machine check.

```json
{"name":"collab_task_deliver","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case","expected_revision":6,"action":"verify","recipe":"git-diff-check"}}
```

Read `checks[recipe].passed` and `checks[recipe].commit`. A completed verification call can record a failed check. For a defect, call `collab_task_update` with `action: "request_changes"`, the latest revision, the submitted `commit` and a reproducible finding in `note`. This returns the task to the implementer. They amend the work in the same worktree and submit the updated SHA for a fresh review and verification.

```json
{"name":"collab_task_update","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case","expected_revision":7,"action":"approve","commit":"0123456789abcdef0123456789abcdef01234567","note":"Reviewed the regression assertion and confirmed the required check passed on this commit."}}
```

## 4. Lead — record the human merge, clean up, archive

Report the approved SHA and source branch to the human deciding the merge. After the approved SHA becomes reachable from the actual local target branch, record the merge. Fast-forward and merge commits preserve that SHA. A squash or cherry-pick that drops it cannot satisfy this check.

```json
{"name":"collab_task_deliver","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case","expected_revision":8,"action":"record_merge","target_branch":"main"}}
```

Inspect `delivery.approved_commit`, `integration_commit` and `target_head`. Then call cleanup **from another checkout**, such as the main workspace. Cleanup verifies the exact managed worktree and rejects changed, untracked and ignored files. Preserve anything still needed and inspect again if it refuses.

```json
{"name":"collab_task_deliver","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case","expected_revision":9,"action":"cleanup"}}
```

```json
{"name":"collab_task_deliver","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"edge-case","expected_revision":10,"action":"archive"}}
```

Report the archived state, integration commit, observed checks and `delivery.cleanup_outcome`. The local branch and task history remain available.

## Handoffs, parallel work and recovery

| Situation | Action |
| --- | --- |
| A client reconnects or a write reports a revision conflict | Read `collab_task_get` and check whether the intended change already landed. Retry only if the role, SHA and state still permit it. To replay events, call `collab_task_wait` with the workspace, task ID and `after_revision: 0`. Continue from the returned `cursor`. Drain pages while `has_more`, then use `timeout_ms: 25000` to follow new events. |
| A worker is waiting or a pickup is overdue | The current implementer or reviewer can `block` with `waiting_for` set to `human`, `dependency`, `client` or `other` and the reason in `note`. Use `resume` when it clears. The lead can filter `collab_task_list` with `attention_only: true` to see overdue pickups, blockers and requests for human help. |
| An automatic worker owns this worktree | Inspect `automatic_run`. Before transferring work, the lead or implementer can issue `stop_pickup` on a running worker and wait for its final state. Inspect the preserved worktree before another writer acts. |
| Another client takes over as lead | The current lead uses `collab_task_update` with `action: "handoff"`, `agent` set to the next lead, the current revision and a handoff note. The successor reads the same task ID, current roles, evidence and pending decisions. |
| One requirement has independent deliverables | The parent lead creates one task per unit with `parent_task_id` and optional `depends_on` listing existing tasks. Assign independent children in parallel. For dependent work, record prerequisite merges first and assign from a checkout containing the original base and merged prerequisites. Use `collab_task_summary` on the parent to read delivery status and recorded metrics. |
