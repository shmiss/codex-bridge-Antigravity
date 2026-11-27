# codex-bridge-Antigravity

Local Antigravity plugin for delegating work to Codex CLI over MCP. Use it for read-only design discussions, isolated Git worktree tasks, and independent code review.

Antigravity 的本地插件。五个 MCP 工具调用本地 Codex CLI，提供环境检查、只读多轮讨论、工作树任务委派、独立差异审查，以及工作树管理。

## 安装

需要 Node.js 20+、Git 和已登录的 Codex CLI。本项目在 macOS 上使用 Antigravity 桌面端和 Codex CLI `0.169.1` 验证。

```sh
git clone https://github.com/shmiss/codex-bridge-Antigravity.git
cd codex-bridge-Antigravity
./scripts/install.sh
```

脚本部署到 `~/.gemini/config/plugins/codex-bridge/`，写入当前机器的 Node、Codex 和入口脚本绝对路径。运行两次可验证幂等。可通过 `CODEX_BRIDGE_NODE_BIN` 和 `CODEX_BRIDGE_CODEX_BIN` 指定绝对路径。安装器只处理插件目录内的已知文件。Antigravity 中可刷新自定义项或重开 Agent 会话后检查插件和 MCP 工具。

插件 ID 为 `codex-bridge`。在 Antigravity 的「Customizations → Installed」中打开插件的 MCP 标签，可查看五个工具。推荐先调用 `codex_ping` 核对环境，再使用 `codex_discuss` 做一次只读调用。

## 使用

| 工具 | 用途 |
| --- | --- |
| `codex_ping` | 核对可执行路径、版本、本地登录状态和内置模型目录 |
| `codex_discuss` | 只读讨论和追问，返回可复用的 `session_id` |
| `codex_delegate_task` | 默认在项目 `.codex-worktrees/` 下按任务隔离编码 |
| `codex_review_diff` | 只读审查未提交、暂存或分支差异，返回结构化发现 |
| `codex_manage_worktrees` | 列出、查看和清理干净且已合并的受管工作树 |

常用入口是 `codex-collab`，独立代码审查用 `codex-review`。传入同一绝对项目路径可复用桥接会话；继续工作树任务时也可传原 `task_slug`。建议将 `.codex-worktrees/` 加入项目的忽略规则。清理后 Git 分支会保留。未提交审查包含未跟踪文件，256 KiB 以上的差异应先缩小范围。

桥接器以标准输入输出向 Antigravity 提供 MCP，工具调用完成后返回结果。Antigravity 是这里的派单端。CLI 身份验证由 Codex 本机配置提供，`codex_ping` 的模型列表来自 CLI 内置目录。讨论与审查固定使用 `read-only`，委派默认使用 `workspace-write`。任务超时默认十分钟，可通过 `CODEX_BRIDGE_TIMEOUT_MS` 调整。桥接的会话归属记录只包含工作区和任务标识，默认存放在 `~/.gemini/antigravity/scratch/.codex-bridge-state/`，可以用绝对路径 `CODEX_BRIDGE_STATE_DIR` 覆盖。

## 自测

```sh
node --test test/bridge.test.mjs
node test/verify-installed.mjs
```

自测用本机 CLI 检查发现、登录和工具握手，用临时 Git 仓库及模拟 Codex 子进程校验参数、会话、差异范围和进程回收。安装验证从生成的绝对路径启动服务。桌面端已在临时仓库实测只读会话续跑、worktree 委派、交叉审查，以及合并后通过 MCP 清理 worktree。

## 许可证

[MIT](LICENSE)
