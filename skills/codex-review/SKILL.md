---
name: codex-review
description: >-
  Uses local Codex for independent Git diff review. It applies when a user asks
  for a second opinion on code changes, regression risks or missing tests.
---

1. 确定绝对 `workspace_path`，选择 `uncommitted`、`staged` 或 `branch`。分支审查需明确 `base_ref`。
2. 调用 `codex_review_diff`，在 `focus` 写明需要验证的行为，例如并发冲突或兼容性。
3. 核对引用的文件、行号和影响，汇报优先修复项和仍需补测的场景。复审可使用同一 `session_id`。
