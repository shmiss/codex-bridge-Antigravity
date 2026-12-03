# Codex 协作

- 调用 Codex Bridge 时，`workspace_path` 使用当前项目的绝对路径。
- 接单先读 `collab_task_get` 的角色、验收标准与版本。跨端开发、后台派工和接单方 Computer Use 的步骤见插件 `skills/codex-collab/SKILL.md`，也可从 MCP 资源读取。
- 并行写入时，明确文件范围并启用 `use_worktree: true`。非 Git 项目由一方负责写入。
- 合并前独立检查差异和运行相关测试。仅清理已合并且干净的工作树。
