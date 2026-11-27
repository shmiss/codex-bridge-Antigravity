---
name: codex-collab
description: >-
  Coordinates development between Antigravity and local Codex. It applies
  when a user asks Codex to discuss architecture, implement an independent
  module or tests, perform cross-review, or collaborate on a project.
---

1. **方案对齐**。先列出候选方案、关键假设和验收标准，使用 `codex_discuss` 做只读讨论。保存 `session_id`，用一至两轮追问收敛。仍有关键分歧时，记录选项与代价并交用户决定。
2. **接口与分工**。先在主工作区对齐接口并提交共同基线。用 `codex_delegate_task` 交给 Codex 一个可独立验收的模块，传入 `use_worktree: true`、唯一 `task_slug`、负责路径和测试命令。延用方案讨论的 `session_id` 可以保留上下文。Antigravity 在主工作区承担另一个模块。
3. **交叉审查**。用 `codex_manage_worktrees` 的 `diff` 查看委派差异并亲自运行测试。返工时重复使用原 `session_id` 和 `task_slug`。用 `codex_review_diff` 审查 Antigravity 的变更，修复高优先级问题后再合并。
4. **清理与交付**。确认工作树干净且提交已合并后，调用 `codex_manage_worktrees` 的 `cleanup`。交付摘要包含实际改动、测试结果、未解决问题和剩余工作树。

任务模板与审查标准见 [collab-protocol.md](references/collab-protocol.md)。
