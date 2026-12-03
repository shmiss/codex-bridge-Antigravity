import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { runAntigravity } from './antigravity-acp.mjs';
import { modelOverrides, sessionPattern } from './codex-runner.mjs';
import { saveSession } from './session-store.mjs';
import { callTool } from './tools.mjs';
import { changedFiles, gitRoot, taskWorktree } from './worktree-manager.mjs';
import {
  cancellationRequested, claimWorker, getRequests, getState, markInterrupted, openSession, permissionAnswer, recoveryRequired,
  releaseWorker, updateState,
} from './dispatch-store.mjs';

const session = openSession(process.argv[2]);
let closing = false;
let active;

function shutdown() {
  closing = true;
  active?.abort();
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

function jobList() {
  return getRequests(session).map(request => ({ request, state: getState(session, request) }));
}

function previousContext(jobs, requestId, key) {
  let sessionId;
  for (const { request, state } of jobs) {
    if (request.id === requestId) break;
    if (state[key]) sessionId = state[key];
  }
  return sessionId;
}

async function run(jobs, job) {
  const { request } = job;
  let state = job.state;
  const edit = request.payload.kind === 'delegate';
  const workspace_path = session.workspace;
  const session_id = previousContext(jobs, request.id, 'codex_session_id');
  const lastSettings = previousContext(jobs, request.id, 'model_settings');
  const requested = { ...modelOverrides(session.initial.payload), ...lastSettings?.requested, ...modelOverrides(request.payload) };
  function update(type, fields, details) {
    state = updateState(session, request, state, type, fields, details);
  }

  if (cancellationRequested(session, request)) {
    update('aborted', { status: 'aborted', finished_at: Date.now() });
    return;
  }

  active = new AbortController();
  const { signal } = active;
  update('running', { status: 'running', started_at: Date.now(),
    ...(session.backend !== 'antigravity' && { model_settings: { requested, observed: null } }) });
  let observedSessionId;
  const cancellation = setInterval(() => {
    if (cancellationRequested(session, request)) active?.abort();
  }, 100);
  try {
    if (session.backend === 'antigravity') {
      const root = edit ? await gitRoot(workspace_path, signal) : null;
      if (edit && !root) throw new Error('Antigravity development requires a Git repository.');
      const tree = edit ? await taskWorktree(root, session.task_slug, signal) : null;
      const cwd = tree?.worktree_path ?? workspace_path;
      if (tree) update('worktree_ready', tree, tree);
      const result = await runAntigravity({
        cwd, task: request.payload.task, kind: request.payload.kind, signal,
        previousId: previousContext(jobs, request.id, 'antigravity_session_id'),
        onSession(antigravity_session_id) {
          update('antigravity_session_started', { antigravity_session_id }, { antigravity_session_id });
        },
        onProgress(type, details) { update(type, {}, details); },
        async onPermission(info) {
          const needs_input = { ...info, input_id: randomUUID(), choices: ['allow_once', 'reject'] };
          update('needs_input', { status: 'needs_input', needs_input }, { needs_input });
          while (state.status === 'needs_input' && state.needs_input?.input_id === needs_input.input_id) {
            if (cancellationRequested(session, request)) active?.abort();
            signal.throwIfAborted();
            const decision = permissionAnswer(session, request, needs_input.input_id);
            if (decision) {
              update('permission_answered', { status: 'running', needs_input: null }, { decision });
              return decision;
            }
            await delay(100, undefined, { signal });
          }
        },
      });
      if (tree) Object.assign(result, tree, { changed_files: await changedFiles(cwd, signal) });
      update('succeeded', { status: 'succeeded', finished_at: Date.now(), needs_input: null, result });
      return;
    }
    const input = edit
      ? { workspace_path, task_brief: request.payload.task, use_worktree: true, task_slug: session.task_slug, ...requested }
      : { workspace_path, prompt: request.payload.task, ...requested };
    if (session_id) input.session_id = session_id;
    const result = await callTool(edit ? 'codex_delegate_task' : 'codex_discuss', input, signal, {
      requireWorktree: edit,
      onPrepared(tree) {
        const { worktree_path, branch_name } = tree;
        update('worktree_ready', { worktree_path, branch_name }, { worktree_path, branch_name });
      },
      onEvent(event) {
        if (event.type === 'thread.started' && sessionPattern.test(event.thread_id ?? '')) {
          observedSessionId = event.thread_id;
          update('codex_session_started', {}, { codex_session_id: observedSessionId });
        } else if (event.type === 'turn.started') {
          update('turn_started');
        } else if (['item.started', 'item.completed'].includes(event.type) && event.item?.type === 'command_execution') {
          const exit_code = event.item.exit_code;
          update(event.type === 'item.started' ? 'command_started' : 'command_finished', {},
            Number.isInteger(exit_code) ? { exit_code } : {});
        } else if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
          update('agent_message', {}, { text: event.item.text.slice(0, 2_000) });
        } else if (event.type === 'item.completed' && event.item?.type === 'file_change') {
          update('files_changed');
        }
      },
    });
    update('succeeded', { status: 'succeeded', finished_at: Date.now(), result, codex_session_id: result.session_id,
      model_settings: result.model_settings });
  } catch (error) {
    const aborted = signal.aborted;
    if (observedSessionId) {
      try {
        await saveSession(observedSessionId, { workspace: workspace_path, model_settings: state.model_settings,
          ...(edit && { task_slug: session.task_slug }) });
        state = { ...state, codex_session_id: observedSessionId };
      } catch { /* The provider may not have left a resumable session. */ }
    }
    const message = aborted
      ? state.worktree_path ? 'Task stopped. The worktree and any changes were preserved.' : 'Task stopped.'
      : error.message;
    update(aborted ? 'aborted' : 'failed', {
      status: aborted ? 'aborted' : 'failed', finished_at: Date.now(), needs_input: null,
      error: { message, ...(typeof error.code === 'string' && !aborted && { code: error.code }) },
    }, { message });
  } finally {
    clearInterval(cancellation);
    active = null;
  }
}

function closeInterruptedJobs(jobs) {
  const lost = jobs.find(({ state }) => ['running', 'needs_input'].includes(state.status));
  if (lost) markInterrupted(session, lost.request);
  if (!recoveryRequired(session)) return false;
  for (const { request, state } of jobs.filter(({ state }) => ['running', 'queued', 'needs_input'].includes(state.status))) {
    const message = 'Dispatch worker was interrupted. Inspect the previous worktree before starting a new session.';
    updateState(session, request, state, 'failed', {
      status: 'failed', finished_at: Date.now(), needs_input: null, error: { code: 'WORKER_INTERRUPTED', message },
    }, { message });
  }
  return true;
}

while (!closing && jobList().some(({ state }) => ['queued', 'running', 'needs_input'].includes(state.status))) {
  const owner = claimWorker(session);
  if (!owner) break;
  try {
    if (closeInterruptedJobs(jobList())) break;
    while (!closing) {
      const jobs = jobList();
      const job = jobs.find(({ state }) => state.status === 'queued');
      if (!job) break;
      await run(jobs, job);
    }
  } finally {
    releaseWorker(session, owner);
  }
  // Check again after releasing the lease in case a caller queued work during shutdown.
}
