# Local pilot guide

This release candidate builds on 0.4 and its workspace preflight update. Each participant uses a separate client identity on the same trusted developer machine. Use an independent repository or worktree for acceptance runs.

For instructions to give a model in a connected client, open the [agent quick start](../skills/codex-collab/SKILL.md). The MCP server also publishes it as a Markdown resource named **Agent quick start**.

## Install the same artifact on each client

Run `npm pack --ignore-scripts` from the release commit using npm 10.9.2 for the reference build. Compare the SHA-256 of the resulting tarball with the delivered checksum. Extract the tarball to a permanent directory; Node paths produced by the configuration generator point into that directory. The bridge and installer run on Node 20+ using built-in modules. The native DSH bundle also needs its declared DSH MCP client dependency. DSH resolves that dependency when it installs the package.

| Client | How to verify the first connection |
| --- | --- |
| Antigravity | From the extracted package run `./scripts/install.sh`, refresh the plugin in a testing client, and use its tools panel. The installer updates the plugin directory under the selected home. |
| Codex | Generate the stdio entry with `node scripts/client-config.mjs codex`. In a testing session, ask for the task ID and the acceptance criteria from `collab_task_get`. |
| DSH | In the test profile run `dsh plugin --profile headless add /absolute/path/dsh-multi-agent-bridge-0.5.0-rc.1.tgz`. Then run a new task in that profile. The native adapter targets DSH 0.2.2-rc.5. The desktop bundle on macOS also provides its own `runtime/cli/bin/dsh` launcher. |
| WorkBuddy | Add the JSON from `node scripts/client-config.mjs workbuddy` as a stdio MCP connection in a testing client. In a conversation, look up the assigned task and acknowledge it. |

## Select the worker settings

`codex_discuss`, `codex_delegate_task`, `codex_review_diff`, `codex_start` and `codex_send` accept the following optional fields. For example, a direct development request can contain:

```json
{
  "workspace_path": "/path/to/project",
  "task_brief": "Add edge-case tests for the parser.",
  "model": "gpt-6.2-sol",
  "reasoning_effort": "high"
}
```

With no override on the first turn, the local CLI resolves its defaults. A follow-up inherits the preceding requested settings in that session. Supply either field to change it. Keep the request ID stable when retrying the same asynchronous input. Inspect `model_settings.requested` and `model_settings.observed` on turn results. The observation comes from the matching native CLI turn record. An absent or ambiguous observation yields `null`. Billing and provider-side routing require separate provider evidence. Local catalog entries describe CLI capabilities. Account availability is decided by the provider.

## Run a pilot handoff

1. The lead creates a shared task with an absolute workspace path, a brief and acceptance criteria. Set `required_check` to `node-test-macos` or `git-diff-check` when the pilot requires a passing machine check. Existing tasks retain their recorded approval policy.
2. Split separately reviewable units into tasks with `parent_task_id`. On a child that consumes another result, list its prerequisite task IDs in `depends_on`. Independent children can be assigned in parallel. Assign a dependent child from a checkout whose HEAD contains the original base and the recorded, merged prerequisite commits.
3. The assigned implementer acknowledges with `collab_task_update` action `acknowledge`, then obtains the worktree from `collab_task_checkout`. Blocked participants use `block` with `waiting_for` and a specific `note`, followed by `resume` when work resumes. Log a concrete human action with `human_intervention`. Each update takes the current `expected_revision`.
4. The implementer commits in that worktree and submits the SHA, test report and reviewer. The reviewer acknowledges, reads the pinned patch and uses `collab_task_deliver` with `action: "verify"` for machine evidence. The lead can also run verification. A new submission needs its own passing result for any required check.
5. The reviewer approves the exact commit or requests changes. After the user merges it, the lead calls `collab_task_deliver` with `action: "record_merge"` and `target_branch: "main"` (or the actual local branch). The bridge records the reviewed SHA, the first commit on the observed target's first-parent history that contains it, and the tip at observation. Squash and cherry-pick produce different commit IDs; this workflow requires the original approved commit to be reachable.
6. From another checkout, use delivery actions `cleanup` and `archive` in order. The bridge checks the merged target and the exact managed worktree before removal, preserves dirty work and retains the branch and task history.

`node-test-macos` runs the installed Node test runner against a temporary snapshot of the submitted commit inside a macOS system sandbox. It requires Node 22.8+, denies network access and gives the test process a private writable temporary directory. It suits projects whose tests run from the committed sources with the installed runtime. `git-diff-check` runs Git's patch whitespace check. Evidence records the recipe, SHA, timestamps, exit code, bounded output and output digest. Implementer-provided test descriptions remain separate.

## Follow assignments and compare outcomes

An operator can start a local worker for one repository with `node scripts/pickup.mjs codex /absolute/path/to/project --watch` or use `antigravity` for the ACP backend. Omit `--watch` for one scan. It claims unacknowledged implementation assignments for its identity, writes in that task's shared worktree and reports its outcome. Review, submission and merging remain separate actions. Stop an active pickup with the lead's `stop_pickup` action before transferring implementation. An interrupted worker preserves its worktree for inspection. DSH and WorkBuddy can acknowledge assignments inside their host conversations.

Inspect `attention` on task get, list or wait. A new assignment starts a receipt deadline (15 minutes by default, configurable with `pickup_timeout_ms`). `attention_only: true` filters the list. After a deadline, a read or an outstanding wait can surface `pickup_overdue`. An acknowledgement records that the worker has accepted the assignment. `needs_human` includes the reason that the worker recorded. A closed desktop host receives updates on its next read.

Use `collab_task_summary` on a parent for child progress, dependencies, recorded human interventions and requested changes. The elapsed value covers the interval from first assignment to the last recorded merge across the delivered work. To compare with a single-agent task of comparable scope, pass `baseline_elapsed_ms` and `baseline_reference`, and optionally `baseline_agent`, `baseline_human_interventions` and `baseline_rework_rounds`. The baseline is caller-reported. Record acceptance criteria, test coverage and working conditions for both tasks. Interpret the difference only after both deliveries are complete; for example, recording a merge the following day adds that delay to the measured interval.

## Troubleshoot a trial

```sh
node scripts/doctor.mjs workbuddy --workspace /path/to/project --task task-id
node scripts/doctor.mjs dsh --host-error-stdin < host-error.txt
```

The diagnostic starts a separate local MCP server for the requested identity and reports its version, protocol, tool count and available worker checks. Specify a task to see its last revision, role and receipt state. Supply an observed host error on stdin to classify an authentication or permission message. The diagnostic omits the supplied error text from its output.

| Observation | Next action |
| --- | --- |
| Host reports a missing model credential or authentication required | Sign in to the profile that runs that model. A successful tools/list handshake can precede model authentication. |
| Host denies an MCP call or requests approval | Check the decision for that tool in the calling client. Review and grant only the operation needed for the task. |
| Task is waiting for acknowledgement | Open the assigned client, query its implementer or reviewer queue and acknowledge the assignment. |
| No native settings record for a successful Codex turn | Use the requested values when reporting intent; keep the actual values unknown. |
| Tests did not start in the OS sandbox | Inspect the OS error and test-runtime requirements. Keep the task awaiting verification until its selected recipe has a passing result for the submitted SHA. |
