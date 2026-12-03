import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { inspectAntigravity } from './antigravity-acp.mjs';
import { modelFields, modelOverrides } from './codex-runner.mjs';
import {
  answerPermission, currentWorker, dispatchIdPatterns, enqueueRequest, getRequest, getState, isTerminal, openSession,
  requestCancellation, snapshot, startSession,
} from './dispatch-store.mjs';
import { validateArguments } from './tools.mjs';
import { committedHead, gitRoot, workspace } from './worktree-manager.mjs';

const worker = fileURLToPath(new URL('./dispatch-worker.mjs', import.meta.url));
const requestId = {
  type: 'string', pattern: dispatchIdPatterns.request,
  description: 'Unique ID for this turn. Reuse exactly this ID when retrying a request.',
};
const sessionId = { type: 'string', pattern: dispatchIdPatterns.session, description: 'Bridge session ID returned by the start tool.' };
const task = { type: 'string', minLength: 1, maxLength: 65536 };
const kind = { type: 'string', enum: ['discuss', 'delegate'], description: 'discuss is read-only. delegate requires a Git worktree.' };
const startFields = { request_id: requestId, workspace_path: { type: 'string', minLength: 1, maxLength: 4096 }, task, kind: { ...kind, default: 'discuss' } };

function definition(name, description, properties, required) {
  return { name, description, inputSchema: { type: 'object', additionalProperties: false, properties, required } };
}

export const dispatchDefinitions = [
  definition('codex_start', 'Start a durable Codex task and return immediately. Poll codex_wait for progress or the result.', {
    ...startFields, ...modelFields,
  }, ['request_id', 'workspace_path', 'task']),
  definition('codex_send', 'Queue another turn in the same bridge session. It starts after earlier turns finish.', {
    session_id: sessionId, request_id: requestId, task, kind, ...modelFields,
  }, ['session_id', 'request_id', 'task']),
  definition('codex_wait', 'Get status and progress newer than cursor. An MCP reconnect can use the same IDs and cursor.', {
    session_id: sessionId, request_id: requestId,
    cursor: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0 },
    timeout_ms: { type: 'integer', minimum: 0, maximum: 25_000, default: 0 },
  }, ['session_id', 'request_id']),
  definition('codex_cancel', 'Request cancellation for a queued or running task. Poll codex_wait to confirm it stopped.', {
    session_id: sessionId, request_id: requestId,
  }, ['session_id', 'request_id']),
];

export const antigravityDefinitions = [
  ...dispatchDefinitions.map(({ name, description, inputSchema }) => ({
    name: name.replace('codex_', 'antigravity_'),
    description: description.replace('Codex', 'Antigravity').replace('codex_wait', 'antigravity_wait'),
    inputSchema: name === 'codex_send' ? {
      ...inputSchema,
      properties: { session_id: sessionId, request_id: requestId, task },
    } : name === 'codex_start' ? {
      ...inputSchema,
      properties: { ...startFields, kind: { ...kind, default: 'discuss', description: 'discuss uses plan mode. delegate uses a Git worktree and review mode.' } },
    } : inputSchema,
  })),
  definition('antigravity_ping', 'Find the Antigravity CLI and show the isolated ACP profile and its login command.', {}, []),
  definition('antigravity_reply', 'Respond to an Antigravity permission prompt. Allow once only after the user explicitly approves this exact operation.', {
    session_id: sessionId, request_id: requestId, input_id: { type: 'string', pattern: dispatchIdPatterns.request },
    decision: { type: 'string', enum: ['allow_once', 'reject'] },
  }, ['session_id', 'request_id', 'input_id', 'decision']),
];

async function ensureWorker(session, request) {
  if (isTerminal(getState(session, request).status) || currentWorker(session).active) return;
  const child = spawn(process.execPath, [worker, session.id], { detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref();
}

async function checkKind(kind, project, signal) {
  if (kind !== 'delegate') return;
  const root = await gitRoot(project, signal);
  if (!root) throw new Error('Asynchronous development requires a Git repository for worktree isolation. Use collab_workspace_inspect to check this folder.');
  await committedHead(root, signal);
}

export async function callDispatch(name, args, signal) {
  const backend = name.startsWith('antigravity_') ? 'antigravity' : 'codex';
  const available = backend === 'antigravity' ? antigravityDefinitions : dispatchDefinitions;
  const tool = available.find(tool => tool.name === name);
  if (!tool) throw new Error('Unknown dispatch tool.');
  validateArguments(tool, args);
  signal?.throwIfAborted();
  const action = name.slice(backend.length + 1);
  if (action === 'ping') return inspectAntigravity(signal);
  if (action === 'start') {
    const cwd = await workspace(args.workspace_path);
    const kind = args.kind ?? 'discuss';
    await checkKind(kind, cwd, signal);
    const session = startSession(args.request_id, cwd, { kind, task: args.task, ...modelOverrides(args) }, backend);
    await ensureWorker(session, session.initial);
    return snapshot(session, session.initial);
  }

  const session = openSession(args.session_id);
  if ((session.backend ?? 'codex') !== backend) throw new Error('Session belongs to another bridge backend.');
  if (action === 'send') {
    const kind = args.kind ?? session.initial.payload.kind;
    await checkKind(kind, session.workspace, signal);
    const request = enqueueRequest(session, args.request_id, { kind, task: args.task, ...modelOverrides(args) });
    await ensureWorker(session, request);
    return snapshot(session, request);
  }

  const request = getRequest(session, args.request_id);
  if (action === 'reply') {
    answerPermission(session, request, args.input_id, args.decision);
    return { ...snapshot(session, request), reply_accepted: true };
  }
  if (action === 'cancel') {
    if (!isTerminal(getState(session, request).status)) requestCancellation(session, request);
    await ensureWorker(session, request);
    return snapshot(session, request);
  }

  const cursor = args.cursor ?? 0;
  const cutoff = Date.now() + (args.timeout_ms ?? 0);
  await ensureWorker(session, request);
  for (;;) {
    const state = snapshot(session, request, cursor);
    if (isTerminal(state.status) || state.cursor > cursor || Date.now() >= cutoff) return state;
    await delay(Math.min(150, Math.max(0, cutoff - Date.now())), undefined, { signal });
  }
}
