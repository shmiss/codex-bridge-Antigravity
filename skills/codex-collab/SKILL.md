---
name: codex-collab
description: >-
  Coordinates development between Antigravity and local Codex. It applies
  when a user asks Codex to discuss architecture, implement an independent
  module or tests, perform cross-review, or collaborate on a project.
---

只读讨论可直接开始。派工写代码前用 `collab_workspace_inspect` 核对项目路径、实际仓库根目录、起始提交和待提交改动。普通目录内若要原地写入，先向用户说明实际写入位置，再用 `codex_delegate_task` 并传 `use_worktree: false`。若要隔离开发，选好本次需要的相对文件路径，调用 `collab_workspace_baseline` 的 `preview`。向用户展示目录和完整文件清单，获得确认后才用相同清单及 `preview_id` 调用 `create`。已有仓库沿用其提交流程，工作树以已提交的内容为起点。

涉及 Codex、DSH、Antigravity 或 WorkBuddy 交接时，用 `collab_task_list` 或 `collab_task_get` 查当前任务。任务已经存在就沿用任务 ID 和验收条件。换主控用 `collab_task_update` 的 `handoff`，实现者用 `collab_task_checkout` 进入任务工作树，审查者按 `collab_task_diff` 返回的提交核对实际测试结果。

1. **方案对齐**。先列出候选方案、关键假设和验收标准，使用 `codex_discuss` 做只读讨论。保存 `session_id`，用一至两轮追问收敛。仍有关键分歧时，记录选项与代价并交用户决定。
2. **接口与分工**。先在主工作区对齐接口并提交共同基线。用 `codex_delegate_task` 交给 Codex 一个可独立验收的模块，传入 `use_worktree: true`、唯一 `task_slug`、负责路径和测试命令。延用方案讨论的 `session_id` 可以保留上下文。Antigravity 在主工作区承担另一个模块。
3. **交叉审查**。用 `codex_manage_worktrees` 的 `diff` 查看委派差异并亲自运行测试。返工时重复使用原 `session_id` 和 `task_slug`。用 `codex_review_diff` 审查 Antigravity 的变更，修复高优先级问题后再合并。
4. **清理与交付**。确认工作树干净且提交已合并后，调用 `codex_manage_worktrees` 的 `cleanup`。交付摘要包含实际改动、测试结果、未解决问题和剩余工作树。

耗时较长的任务用 `codex_start` 后台派单，传入唯一 `request_id`。需要写入时设置 `kind: "delegate"`，让桥接器创建工作树。保存桥接返回的 `session_id` 和 `request_id`。用 `codex_wait` 的 `cursor` 增量查进度，返工用 `codex_send` 在同会话排队，停止用 `codex_cancel` 并再次查询确认。后台会话 ID 用于这四个工具，短调用仍使用 Codex CLI 会话 ID。

领取任务时用 `collab_task_update` 的 `acknowledge`，等待答复或依赖时用 `block` 记录原因，恢复时用 `resume`。父任务和依赖通过 `parent_task_id`、`depends_on` 创建，主控用 `collab_task_summary` 检查并行子任务。向 Codex 委派时可逐次指定 `model` 与 `reasoning_effort`，交付时引用 `model_settings.observed` 中可核实的值。

共享任务需要机器测试凭据时，创建任务时选 `required_check`，提交后用 `collab_task_deliver` 的 `verify` 检查同一提交。人工合并后依次执行 `record_merge`、`cleanup`、`archive`。任务模板与审查标准见 [collab-protocol.md](references/collab-protocol.md)。
