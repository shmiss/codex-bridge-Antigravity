import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

const sessionPattern = '^[a-f0-9]{32}$';
const requestPattern = '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$';
export const dispatchIdPatterns = { session: sessionPattern, request: requestPattern };
const validRequest = new RegExp(requestPattern);
const terminal = new Set(['succeeded', 'failed', 'aborted']);
export const isTerminal = status => terminal.has(status);

export function stateDirectory() {
  const base = process.env.CODEX_BRIDGE_STATE_DIR ?? join(homedir(), '.gemini', 'antigravity', 'scratch', '.codex-bridge-state');
  if (!isAbsolute(base)) throw new Error('CODEX_BRIDGE_STATE_DIR must be an absolute path.');
  return join(base, 'dispatch-v1');
}

function ensurePrivate(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw new Error('Dispatch storage must be a private directory owned by the current user.');
  }
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function writeJson(path, value, exclusive = false) {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  try {
    if (exclusive) linkSync(temporary, path);
    else renameSync(temporary, path);
    return true;
  } catch (error) {
    if (exclusive && error.code === 'EEXIST') return false;
    throw error;
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function sessionPath(id) {
  if (!new RegExp(sessionPattern).test(id)) throw new Error('Invalid dispatch session ID.');
  return join(stateDirectory(), id);
}

function requestPath(session, id, suffix) {
  if (!validRequest.test(id)) throw new Error('Invalid dispatch request ID.');
  return join(session.directory, 'requests', `${id}.${suffix}`);
}

export function openSession(id) {
  const directory = sessionPath(id);
  const data = readJson(join(directory, 'session.json'));
  if (!data) throw new Error('Dispatch session not found.');
  return { ...data, directory };
}

function newRequest(id, payload) {
  return { id, payload, created_at: Date.now(), order: process.hrtime.bigint().toString() };
}

export function startSession(requestId, workspace, payload, backend = 'codex') {
  const id = createHash('sha256').update(`${backend}-dispatch-v1:${requestId}`).digest('hex').slice(0, 32);
  const directory = sessionPath(id);
  ensurePrivate(stateDirectory());
  ensurePrivate(directory);
  ensurePrivate(join(directory, 'requests'));
  const manifest = { id, workspace, backend, initial: newRequest(requestId, payload), task_slug: `task-${id.slice(0, 16)}` };
  writeJson(join(directory, 'session.json'), manifest, true);
  const session = openSession(id);
  if (session.workspace !== workspace || JSON.stringify(session.initial.payload) !== JSON.stringify(payload)) {
    throw new Error('request_id already belongs to a different dispatch.');
  }
  return session;
}

export function getRequest(session, id) {
  if (id === session.initial.id) return session.initial;
  const request = readJson(requestPath(session, id, 'input'));
  if (!request) throw new Error('Dispatch request not found.');
  return request;
}

export function getRequests(session) {
  const rest = readdirSync(join(session.directory, 'requests'))
    .filter(name => name.endsWith('.input')).map(name => getRequest(session, name.slice(0, -6)));
  rest.sort((a, b) => a.created_at - b.created_at || Math.sign(Number(BigInt(a.order) - BigInt(b.order))) || a.id.localeCompare(b.id));
  return [session.initial, ...rest];
}

export function enqueueRequest(session, id, payload) {
  if (id === session.initial.id) throw new Error('Use codex_start to repeat the initial dispatch.');
  const path = requestPath(session, id, 'input');
  if (!existsSync(path)) {
    if (recoveryRequired(session)) throw new Error('Dispatch worker was interrupted. Inspect its worktree and start a new session.');
    if (getRequests(session).length >= 128) throw new Error('Session request limit reached. Start a new session.');
    writeJson(path, newRequest(id, payload), true);
  }
  const request = getRequest(session, id);
  if (JSON.stringify(request.payload) !== JSON.stringify(payload)) throw new Error('request_id already belongs to a different turn.');
  return request;
}

export function getState(session, request) {
  return readJson(requestPath(session, request.id, 'state')) ?? {
    status: 'queued', cursor: 1, events: [{ cursor: 1, type: 'queued', timestamp: request.created_at }],
  };
}

export function updateState(session, request, state, type, fields = {}, details = {}) {
  const cursor = state.cursor + 1;
  const events = [...state.events.slice(-79), { cursor, type, timestamp: Date.now(), ...details }];
  const value = { ...state, ...fields, cursor, events };
  writeJson(requestPath(session, request.id, 'state'), value);
  return value;
}

export function cancellationRequested(session, request) {
  return existsSync(requestPath(session, request.id, 'cancel'));
}

export function requestCancellation(session, request) {
  writeJson(requestPath(session, request.id, 'cancel'), { at: Date.now() }, true);
}

export function permissionAnswer(session, request, inputId) {
  if (!validRequest.test(inputId)) throw new Error('Invalid permission request ID.');
  return readJson(requestPath(session, request.id, `answer-${inputId}`))?.decision;
}

export function answerPermission(session, request, inputId, decision) {
  const existing = permissionAnswer(session, request, inputId);
  if (existing === decision) return;
  const state = getState(session, request);
  if (existing || cancellationRequested(session, request) || state.status !== 'needs_input' ||
    state.needs_input?.input_id !== inputId || !state.needs_input.choices.includes(decision)) {
    throw new Error('This permission choice is no longer available. Refresh task status before replying.');
  }
  if (!writeJson(requestPath(session, request.id, `answer-${inputId}`), { decision }, true) &&
    permissionAnswer(session, request, inputId) !== decision) {
    throw new Error('This permission request was answered by another client.');
  }
}

export function snapshot(session, request, after = 0) {
  const { events, ...state } = getState(session, request);
  const first = events[0]?.cursor ?? 1;
  return {
    session_id: session.id, request_id: request.id, workspace_path: session.workspace, ...state,
    cancellation_requested: !isTerminal(state.status) && cancellationRequested(session, request),
    events_truncated: after + 1 < first,
    events: events.filter(event => event.cursor > after),
  };
}

function processExists(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

export function currentWorker(session) {
  let generation = 0;
  for (const entry of readdirSync(session.directory)) {
    const match = /^worker-(\d+)\.owner$/.exec(entry);
    if (match) generation = Math.max(generation, Number(match[1]));
  }
  if (!generation) return { generation, active: false };
  const data = readJson(join(session.directory, `worker-${generation}.owner`));
  const released = existsSync(join(session.directory, `worker-${generation}.done`));
  return { generation, active: !released && processExists(data?.pid) };
}

export function claimWorker(session) {
  const current = currentWorker(session);
  if (current.active) return null;
  const next = current.generation + 1;
  return writeJson(join(session.directory, `worker-${next}.owner`), { pid: process.pid }, true) ? next : null;
}

export function releaseWorker(session, generation) {
  writeJson(join(session.directory, `worker-${generation}.done`), { at: Date.now() }, true);
}

export function recoveryRequired(session) {
  return existsSync(join(session.directory, 'interrupted.json'));
}

export function markInterrupted(session, request) {
  writeJson(join(session.directory, 'interrupted.json'), { request_id: request.id }, true);
}

export function worktreeHasDispatch(root, slug) {
  const key = /^task-([a-f0-9]{16})$/.exec(slug)?.[1];
  if (!key) return false;
  let entries;
  try { entries = readdirSync(stateDirectory()); } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  for (const entry of entries.filter(name => name.startsWith(key) && /^[a-f0-9]{32}$/.test(name))) {
    const session = openSession(entry);
    const path = relative(root, session.workspace);
    if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path) || session.task_slug !== slug) continue;
    if (getRequests(session).some(request => request.payload.kind === 'delegate' && !isTerminal(getState(session, request).status))) return true;
  }
  return false;
}
