# codex-bridge-Antigravity

Local bridge for collaboration between Antigravity and Codex CLI. It exposes MCP tools for background tasks, isolated Git worktrees, and code review. The Codex-to-Antigravity entry point connects to Antigravity CLI over ACP.

连接 Antigravity 与 Codex CLI 的本地 MCP 桥接。支持后台派单、多轮续跑、独立工作树开发和差异审查。

## 安装

需要 Node.js 20+、Git 和已登录的 Codex CLI。本项目在 macOS 上使用 Antigravity 桌面端和 Codex CLI `0.169.1` 验证。

```sh
git clone https://github.com/shmiss/codex-bridge-Antigravity.git
cd codex-bridge-Antigravity
./scripts/install.sh
```

脚本部署到 `~/.gemini/config/plugins/codex-bridge/`，写入当前机器的 Node、Codex 和入口脚本绝对路径。运行两次可验证幂等。可通过 `CODEX_BRIDGE_NODE_BIN` 和 `CODEX_BRIDGE_CODEX_BIN` 指定绝对路径。安装器只处理插件目录内的已知文件。Antigravity 中可刷新自定义项或重开 Agent 会话后检查插件和 MCP 工具。

插件 ID 为 `codex-bridge`。在 Antigravity 的「Customizations → Installed」中打开插件的 MCP 标签，可查看工具。推荐先调用 `codex_ping` 核对环境，再使用 `codex_discuss` 做一次只读调用。

## 使用

| 工具 | 用途 |
| --- | --- |
| `codex_ping` | 核对可执行路径、版本、本地登录状态和内置模型目录 |
| `codex_discuss` | 只读讨论和追问，返回可复用的 `session_id` |
| `codex_delegate_task` | 默认在项目 `.codex-worktrees/` 下按任务隔离编码 |
| `codex_review_diff` | 只读审查未提交、暂存或分支差异，返回结构化发现 |
| `codex_manage_worktrees` | 列出、查看和清理干净且已合并的受管工作树 |
| `codex_start` | 创建桥接会话，派发首个后台任务并立即返回两个 ID |
| `codex_send` | 在同一桥接会话排队追加任务，继续 Codex 的上下文 |
| `codex_wait` | 按游标查询某个任务的进度、结果或错误 |
| `codex_cancel` | 请求取消某个排队或运行中的任务 |

常用入口是 `codex-collab`，独立代码审查用 `codex-review`。传入同一绝对项目路径可复用桥接会话；继续工作树任务时也可传原 `task_slug`。建议将 `.codex-worktrees/` 加入项目的忽略规则。清理后 Git 分支会保留。未提交审查包含未跟踪文件，256 KiB 以上的差异应先缩小范围。

CLI 身份验证由 Codex 本机配置提供，`codex_ping` 的模型列表来自 CLI 内置目录。讨论与审查固定使用 `read-only`，委派默认使用 `workspace-write`。单次 Codex 回合超时默认十分钟，可通过 `CODEX_BRIDGE_TIMEOUT_MS` 调整。会话归属、后台任务输入、状态和最近进度保存在当前用户的私有目录，默认位于 `~/.gemini/antigravity/scratch/.codex-bridge-state/`，可以用绝对路径 `CODEX_BRIDGE_STATE_DIR` 覆盖。

### 后台派单

1. 调用 `codex_start`，传入绝对 `workspace_path`、任务内容 `task`、唯一 `request_id`。默认 `kind: "discuss"` 为只读。写入任务显式使用 `kind: "delegate"`，必须有 Git 仓库并使用独立 worktree。
2. 保存返回的 `session_id` 和 `request_id`。用 `codex_wait` 查询，传上次 `cursor` 获取之后的进度。`timeout_ms` 可设为 `0` 至 `25000`，只控制这次等待。终态包括 `succeeded`、`failed`、`aborted`。
3. 调用 `codex_send`，传原 `session_id` 和新的 `request_id`。任务按顺序执行，沿用会话初始任务类型，也可在本轮显式覆盖 `kind`。同一请求因断连重试时，保持 ID 和内容一致。
4. 要停止一个任务，用这对 ID 调用 `codex_cancel`，再用 `codex_wait` 确认。已经写进 worktree 的改动会保留，供审查或返工。

后台进程独立于 MCP 连接。换会话或重连后，可用原 ID 查询进度。若后台进程本身意外退出，桥接器会保留任务记录和已创建的工作树，阻止自动重放。`codex_send` 在前一轮结束后执行。

### 从 Codex 派单给 Antigravity

反向入口使用 Antigravity CLI 的 ACP 接口。它使用独立的本地 CLI 配置目录，默认位于桥接状态目录下的 `antigravity-profile`。桌面应用的会话和登录态由桌面应用管理。首次使用时，在终端执行一次登录，并根据 Google 的提示操作。

```sh
node server/antigravity-login.mjs
```

然后在同一源码目录为 Codex 注册反向入口，并新开 Codex 会话。

```sh
codex mcp add antigravity_bridge -- "$(command -v node)" "$PWD/server/index.mjs" --backend antigravity
```

`antigravity_ping` 输出 CLI 路径、版本和隔离配置目录。可通过绝对路径 `CODEX_BRIDGE_AGY_BIN` 指定 `agy`，或通过 `CODEX_BRIDGE_AGY_PROFILE_DIR` 指定另一个私有配置目录。登录和服务使用同一设置。

- `antigravity_start`、`antigravity_send`、`antigravity_wait`、`antigravity_cancel` 沿用后台派单的 ID 和游标用法。讨论使用 Antigravity 的计划模式，开发使用独立 Git worktree。反向会话的任务类型在首次派单时固定。
- 开发任务请求权限时，`antigravity_wait` 返回 `needs_input`。由用户确认具体操作后，再调用 `antigravity_reply`，传入该回合及请求的 `input_id`，选择 `allow_once` 或 `reject`。两者都只作用于一次请求。
- 两个方向都支持排队追加。重连后可读回任务状态，回复仍通过原桥接会话执行。

## 自测

```sh
node --test test/bridge.test.mjs test/antigravity.test.mjs
node test/verify-installed.mjs
node test/verify-installed.mjs --reverse
```

自测用本机 CLI 检查环境和工具握手，用临时 Git 仓库及模拟执行器校验会话、审批、差异范围和进程回收。桌面端已实测 Antigravity → Codex 的会话续跑、worktree 委派和交叉审查。Codex → Antigravity 已验证真实 ACP 握手，登录后的模型回合仍待验证。

## 许可证

[MIT](LICENSE)
