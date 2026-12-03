---
name: codex-collab
description: >-
  Coordinates local Codex, Antigravity, DeepSeek Harness and WorkBuddy when a
  user asks agents to hand off development, review a change, delegate a UI
  check to a receiving agent, or continue an existing bridge task.
---

# Agent quick start

Find your identity in the bridge's MCP initialization instructions. Check the tools exposed by this connection. A host may prefix tool names with its server name. The examples use the names from MCP `tools/list` and absolute local workspace paths.

| What the user wants | First action |
| --- | --- |
| Continue work already assigned to this agent | With a task ID, call `collab_task_get`. Otherwise call `collab_task_list` with `role: "implementer"` or `"reviewer"`. Read the current brief, acceptance criteria and latest revision. |
| Split work across clients or hand over the lead | Inspect the workspace, then follow [shared tasks by role](references/collab-protocol.md). Every participant uses its own client identity and the same local repository and bridge state. |
| Ask one background model for a plan, implementation or code review | Choose an available provider from [direct sessions](references/provider-tools.md). Record the returned session identifiers to continue the same conversation. |
| Have another agent open a page, operate an app or verify a UI | Assign a shared task to a session with the necessary tools. Follow [Computer Use by the receiving agent](references/computer-use.md) for the brief, receipt, evidence and blocking conditions. |

## Start from the actual workspace

Before delegating edits, call `collab_workspace_inspect`. An existing repository can have local changes the worker cannot see in a new worktree. Confirm the reported root and commit. In an ordinary folder, read-only discussion works directly. For one Codex writer, explain where the edits will land and explicitly use `codex_delegate_task` with `use_worktree: false`. For shared work, use the baseline preview and approval steps in the [shared task runbook](references/collab-protocol.md). An existing repository with no commits uses its own initial-commit workflow.

## From design to delivery

1. For a design decision, discuss the options and acceptance criteria with the available provider. For an unresolved trade-off, use the same session to narrow the question, then bring the remaining decision to the user.
2. Agree on shared interfaces before splitting dependent edits. Commit the common starting point and give each parallel writer a separate worktree, a file scope and a testable outcome.
3. For a shared submission, the assigned independent reviewer checks the exact SHA. For a direct Codex task, inspect its worktree diff, run the relevant tests, and use the same session and task slug for rework. See the [review instructions](../codex-review/SKILL.md).
4. Report what changed, the observed test results and remaining work. After the human-approved merge, follow the cleanup procedure for the workflow that created the worktree.

If the host exposes MCP resources, use `resources/list` to find these guides and `resources/read` to read one page. Hosts with package-file access can follow the same relative links on disk. For setup or a missing tool, see [client troubleshooting](../../docs/pilot.md#troubleshoot-a-trial).
