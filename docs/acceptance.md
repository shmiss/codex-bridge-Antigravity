# Pilot acceptance on macOS

The release candidate was developed from 0.4.0 commit `b7110f3` and the workspace preflight commit `04d2be5`. The following checks were run on December 3, 2026 with disposable projects and separate bridge state.

All 37 regression tests passed with the macOS sandbox case enabled, with zero skips. The standalone MCP cold handshake took 103 ms in this run. An earlier parallel run on a heavily loaded host hit fixture deadlines and the 500 ms handshake threshold. The release runs test files serially and retains the original handshake threshold.

## Host evidence

| Host | Observed on this machine | Remaining acceptance |
| --- | --- | --- |
| Codex CLI 0.171.0-alpha.13.2 | A signed-in model called MCP to read the shared brief and implemented a negative-number test in the assigned shared worktree. Its native turn record included `gpt-6.2-sol` and `medium`. A separate development turn used `low`. | Repeat on other supported Codex builds and account configurations. |
| Antigravity desktop 1.147.6.1557, bundled agy 1.5.5 | An isolated agy process negotiated ACP protocol 1. Creating a model session returned `Authentication required`. | New plugin build loaded in a signed-in desktop conversation, followed by a task, an acknowledgement and an independent review. |
| DeepSeek Harness 0.2.2-rc.5 | The bundled CLI installed the third-party package in a disposable headless profile. Its host launched the MCP server and listed 26 tools. A separate model-turn probe returned `MISSING_CREDENTIAL` for that profile. | Authenticated model pickup, handoff and completion in the native host. |
| WorkBuddy desktop 5.11.3, bundled CLI 2.176.0 | The desktop application's bundled lite worker started with a temporary MCP configuration and listed 26 tools. The isolated profile requested login before a model answer. | Signed-in desktop conversation picking up and reviewing an actual submission. |

In this environment DSH's shell shim referred to a missing Node installation. The CLI shipped with the desktop application worked. During native installation pnpm reported unresolved peer declarations for host-provided DSH components. The subsequent tools/list exchange was observed from the native host. WorkBuddy's bundled CLI required its lite worker entry point. The Antigravity and WorkBuddy desktop windows in use were left open.

## Computer Use receipt

On December 3, 2026 an MCP test client with the Antigravity identity assigned a UI check to Codex in a temporary Git repository. A separately started Codex agent acknowledged the assignment and used its own browser tool in a new Chrome tab. It observed “等待操作”, clicked “生成验收回执”, read the newly generated value `CU-8A6D8996` and wrote it to the task as a progress event. The lead's independent MCP read returned the same value and identified Codex as the reporter.

The browser rejected the original file URL. The successful attempt used a temporary loopback HTTP page. This exercises a connected Codex receiver with browser tools. Desktop auto-wakeup, browser access in background `codex exec` or `agy acp`, native-app controls, and UI execution by the other three receiving hosts still need separate trials.

## Agent manual verification

Four independent stdio test connections read all seven manual resources. All 23 JSON examples were extracted from the Markdown and sent to the bridge using temporary paths, actual revisions and returned IDs. The 16 shared-task examples ran against real Git. The main checkout stayed clean through review, both tests passed after the merge, cleanup removed the task worktree and the fourth identity read back the archive at revision 11. The bridge rejected self-review, a stale revision and an attempt to record a merge before integration.

The two Computer Use examples exercised assignment, blocking and a simulated progress receipt. The separate browser test above provides the live UI evidence. The five direct-provider and review examples ran with a CLI test double in a temporary repository.

## Observed delivery

Four MCP connections carried the roles. Codex was a real model. The Antigravity lead, WorkBuddy reviewer and DSH successor were test clients using the production stdio entry points. A driver performed the local Git merge in the disposable repository.

| Item | Observed value |
| --- | --- |
| Task | `mixed-real-codex` |
| Baseline | `5b38dabfbdbcfdd384e714b7b94babc56f98604f` |
| Reviewed, machine-tested and fast-forwarded to main | `2d1c7f5fd3629efe45f01425fcb3e772f2874627` |
| Native turn settings | `gpt-6.2-sol`, `medium` |
| Tests | 2 passed in the worktree, 2 passed in the sandboxed check, 2 passed after merge |
| Machine evidence output SHA-256 | `e07724c928e1259b625d82c5fc1e877bbe6810eedad1b461534998533379c90f` |
| Final state | Main was clean before the merge. Worktree removed, task archived, DSH held the lead. |
| Recorded elapsed time | 107,774 ms from assignment to recording the merge |
| Counters | 0 requests for changes, 0 explicitly logged human-intervention events |

The human merge step was exercised by the driver. The intervention count measures explicit events. No matched single-agent run was recorded, so this result provides no measured time or cost saving.

Additional checks covered parallel independent worktrees, prerequisite SHAs, concurrent receipt claims, cancellation, retesting a revised submission, preserving dirty work and recording a target branch that has advanced since the merge. A macOS test fixture attempted an external file read, external file write and a network listener. All three operations were denied. A separate submitted change marked a failing test with the Git export-ignore attribute; verification still executed that test and prevented approval.
