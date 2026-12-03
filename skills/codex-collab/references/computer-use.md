# Computer Use by the receiving agent

Use this when a lead wants another agent to exercise a real browser or desktop app and report what happened. The bridge carries the assignment and the result. The receiving **session** supplies the browser or desktop tool and its authorization. A client that lists the bridge tools has demonstrated connectivity. Confirm UI access in the particular session that will take the task.

## Lead: write an observable acceptance check

Name the target app or URL, allowed interaction, initial condition, expected change and evidence to return. Use a page reachable from the receiver's environment. A loopback URL reaches the machine that hosts that browser. If producing a screenshot is part of acceptance, specify where the receiver can save it and how the lead can read it.

For example, for an already running local test page with a receipt button, replace the path and URL below. The receiving agent should learn the receipt by clicking. The lead can issue these MCP `tools/call` params in a shared Git repository:

```json
{"name":"collab_task_create","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"ui-receipt","brief":"Using your own browser tool, open http://127.0.0.1:4173/check in a new tab. Read the initial status and click Generate receipt once.","acceptance":"Report the initial status, button label and exact receipt displayed after the click. If the page or tool is unavailable, report the blocker."}}
```

```json
{"name":"collab_task_update","arguments":{"workspace_path":"/absolute/path/to/project","task_id":"ui-receipt","expected_revision":1,"action":"assign","agent":"codex","note":"Perform this check in a session that has browser access."}}
```

Replace the sample actor with the intended recipient and the revision with the value just read. Use an open host conversation for a manual pickup. A Codex or Antigravity implementation watcher starts a separate CLI or ACP model session with its own available tools. Choose manual pickup if the check depends on a tool available only in the desktop conversation. Coordinate with an existing watcher before assigning work to the same identity.

## Receiver: operate the interface and return evidence

1. In your own host, call `collab_task_get` or list your implementer queue. Use `collab_task_update` with `action: "acknowledge"` for a pending manual assignment. Get the current revision before each update.
2. Open the designated target with your available UI tool. Observe the starting state, perform the requested interaction and read the new state. If the task asks for a UI observation, executing page logic, reading fixtures or guessing the expected output cannot establish it.
3. Use `action: "progress"` and put your direct observations in `note`. A useful receipt includes the host and surface (for example Chrome tab), the control, before/after values, and the screenshot or recording path if one was requested and captured. Use the actual observed value when the result differs from the acceptance criterion.
4. If the UI tool is unavailable, authorization is pending or the target cannot be reached, use `action: "block"`. Set `waiting_for` to `human`, `client`, `dependency` or `other` as appropriate, and describe what would unblock the task. Use `resume` when the condition clears. A browser that rejects a file URL may be able to use an authorized local HTTP test page.

## Lead: check the result

Call `collab_task_wait` with the last seen revision to read events, or `collab_task_get` for the latest state. Check the reporting actor, `event.note` and any requested evidence against the acceptance criteria. A pickup acknowledgement proves the agent received the work. A progress note can record a UI result even though the shared Git task still shows `implementing`.

For UI-only work, report the observed result to the user at that point. The shared approval and archive workflow requires an actual new Git submission. When the UI check belongs to a code change, attach the observation to that task and continue with its real commit, reviewer and delivery procedure. A link or path in a note identifies evidence; the bridge does not upload files.

The [host verification record](../../../docs/acceptance.md#computer-use-receipt) describes the Codex browser test and which receiving environments still need a live check.
