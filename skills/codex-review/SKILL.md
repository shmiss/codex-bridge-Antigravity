---
name: codex-review
description: >-
  Uses local Codex for independent Git diff review. It applies when a user asks
  for a second opinion on code changes, regression risks or missing tests.
---

1. Locate `codex_review_diff` in the current connection's tool list. Set `workspace_path` to the absolute path of the worktree containing the proposed change. For an independent first review, start a fresh session. In a plain folder, use read-only discussion about specific files.
2. Select the patch scope. `uncommitted` includes staged, unstaged and eligible untracked changes. `staged` covers the index. `branch` covers committed changes from the merge base to this worktree's HEAD and requires `base_ref`. For a patch above 256 KiB, choose a smaller scope and report its coverage. Specify a behavior to check in `focus`.

```json
{"name":"codex_review_diff","arguments":{"workspace_path":"/absolute/path/to/feature-worktree","diff_scope":"branch","base_ref":"main","focus":"Check empty-input behavior and whether the added regression test exercises it."}}
```

3. Read `verdict` and `findings`. `reviewed: false` with `verdict: null` means the selected patch was empty. Verify the worktree and scope before reporting. For each finding, check its file, line and impact. Report actionable P0/P1/P2 items, observed test results and gaps. Reuse the returned `session_id` and the same workspace for a re-review after fixes.
4. For a shared task, inspect the submitted commit with `collab_task_diff`. Only the assigned independent reviewer can record the review decision against that commit. A direct tool verdict alone leaves the shared task's status unchanged. See the [shared review procedure](../codex-collab/references/collab-protocol.md) and [provider tool guide](../codex-collab/references/provider-tools.md).
