import { spawn } from 'node:child_process';
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { binary, childEnv } from './binaries.mjs';
import { runProcess, turnTimeout } from './codex-runner.mjs';
import { stateDirectory } from './dispatch-store.mjs';

const { name, version } = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));

export function antigravityBinary() {
  const bundled = '/Applications/Gemini.app/Contents/Helpers/agy';
  const agy = binary('agy', process.env.CODEX_BRIDGE_AGY_BIN);
  if (agy) return agy;
  try { accessSync(bundled, constants.X_OK); return bundled; } catch {
    throw new Error('Antigravity CLI not found. Set CODEX_BRIDGE_AGY_BIN to its absolute path.');
  }
}

export function profilePath() {
  const path = process.env.CODEX_BRIDGE_AGY_PROFILE_DIR ?? join(dirname(stateDirectory()), 'antigravity-profile');
  if (!isAbsolute(path)) throw new Error('CODEX_BRIDGE_AGY_PROFILE_DIR must be an absolute path.');
  return path;
}

export function prepareProfile() {
  const path = profilePath();
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw new Error('The Antigravity ACP profile must be a private directory owned by the current user.');
  }
  const actual = realpathSync(path);
  let live;
  try { live = realpathSync(join(homedir(), '.gemini')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (actual === live) throw new Error('Use a dedicated ACP profile instead of the global Gemini directory.');
  return actual;
}

export async function inspectAntigravity(signal) {
  const agy_bin = antigravityBinary();
  const result = await runProcess(agy_bin, ['--version'], { signal, timeout: 5_000 });
  if (result.code !== 0) throw new Error('Antigravity CLI version check failed.');
  const profile_dir = profilePath();
  return { agy_bin, version: result.stdout.trim(), profile_dir, login_args: ['acp', '--gemini-dir', profile_dir, '--login'] };
}

function rpcConnection(cwd, profile, onMessage) {
  const child = spawn(antigravityBinary(), [
    'acp', '--sandbox', '--disable-telemetry', '--include-default-customizations=false', '--gemini-dir', profile,
  ], { cwd, env: childEnv, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const pending = new Map();
  let sequence = 0;
  let closed = false;
  let closeTimer;
  const exited = new Promise(resolve => child.once('close', () => { closed = true; resolve(); }));

  function fail(error) {
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(error); }
    pending.clear();
  }

  function kill(signal) {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); } catch (error) {
      if (error.code !== 'ESRCH') child.kill(signal);
    }
  }

  function send(payload) {
    if (!closed && !child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
    }
  }

  function request(method, params, timeout = 20_000) {
    if (closed) return Promise.reject(new Error('Antigravity ACP process closed.'));
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Antigravity ACP ${method} timed out after ${timeout} ms.`));
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      send({ id, method, params });
    });
  }

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch {
      fail(new Error('Antigravity emitted an invalid ACP message.'));
      return;
    }
    if (typeof message?.method === 'string') {
      Promise.resolve().then(() => onMessage(message, send)).catch(() => {
        if (message.id !== undefined) send({ id: message.id, error: { code: -32603, message: 'Bridge handler failed.' } });
      });
      return;
    }
    const job = pending.get(message?.id);
    if (!job) return;
    pending.delete(message.id);
    clearTimeout(job.timer);
    if (message.error) {
      const error = new Error(String(message.error.message ?? 'Antigravity ACP rejected the request.').slice(0, 350));
      error.code = message.error.code;
      job.reject(error);
    } else job.resolve(message.result);
  });
  child.once('error', error => fail(error));
  child.stdin.on('error', error => fail(error));
  child.once('close', (code, signal) => fail(new Error(`Antigravity ACP process closed (${signal ?? code}).`)));

  async function close() {
    if (!closed && !closeTimer) {
      child.stdin.end();
      closeTimer = setTimeout(() => kill('SIGKILL'), 1_000);
    }
    await exited;
    clearTimeout(closeTimer);
  }

  return { request, send, close, kill };
}

function flatOptions(options = []) {
  return options.flatMap(option => Array.isArray(option.options) ? option.options : [option]);
}

async function setMode(peer, sessionId, metadata, mode) {
  const option = metadata?.configOptions?.find(option => option.category === 'mode' || option.id === 'mode');
  if (option && flatOptions(option.options).some(value => value.value === mode)) {
    if (option.currentValue !== mode) await peer.request('session/set_config_option', { sessionId, configId: option.id, value: mode });
    return;
  }
  const modes = metadata?.modes;
  if (modes?.availableModes?.some(option => option.id === mode)) {
    if (modes.currentModeId !== mode) await peer.request('session/set_mode', { sessionId, modeId: mode });
    return;
  }
  throw new Error(`Antigravity ACP did not advertise the required ${mode} mode.`);
}

export async function runAntigravity({ cwd, task, kind, previousId, signal, onSession, onProgress, onPermission }) {
  signal.throwIfAborted();
  const profile = prepareProfile();
  let sessionId;
  let inTurn = false;
  let reply = '';
  let cancelTimer;
  let permissions = Promise.resolve();
  const peer = rpcConnection(cwd, profile, async (message, send) => {
    if (message.method === 'session/update') {
      if (!inTurn || message.params?.sessionId !== sessionId) return;
      const update = message.params.update;
      const chunk = update?.content?.text;
      if (update?.sessionUpdate === 'agent_message_chunk' && typeof chunk === 'string') {
        reply = (reply + chunk).slice(-65536);
        onProgress('agent_message', { text: chunk.slice(0, 2_000) });
      } else if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
        onProgress('antigravity_tool', { status: update.status, title: String(update.title ?? '').slice(0, 250) });
      }
      return;
    }
    if (message.id === undefined) return;
    if (message.method !== 'session/request_permission' || message.params?.sessionId !== sessionId) {
      send({ id: message.id, error: { code: -32601, message: 'This ACP client does not offer this capability.' } });
      return;
    }
    const options = Array.isArray(message.params.options) ? message.params.options : [];
    const allowed = options.find(option => option.kind === 'allow_once' && typeof option.optionId === 'string');
    const denied = options.find(option => option.kind === 'reject_once' && typeof option.optionId === 'string');
    const next = permissions.then(async () => {
      if (signal.aborted) return;
      if (kind !== 'delegate' || !inTurn || !allowed) return 'reject';
      const tool = message.params.toolCall;
      const raw = tool?.rawInput;
      const details = raw && (typeof raw === 'object' || typeof raw === 'string') ? JSON.stringify(raw) : '';
      return onPermission({
        title: String(tool?.title ?? 'Antigravity tool permission').slice(0, 1_000),
        kind: String(tool?.kind ?? 'other').slice(0, 50),
        paths: Array.isArray(tool?.locations) ? tool.locations.slice(0, 12).flatMap(location =>
          typeof location?.path === 'string' ? [location.path.slice(0, 512)] : []) : [],
        ...(details && { input_preview: details.slice(0, 2_000), preview_truncated: details.length > 2_000 }),
      });
    });
    // Serialize prompts so a second permission request cannot replace a pending approval.
    permissions = next.then(() => {}, () => {});
    const choice = await next.catch(() => undefined);
    const option = signal.aborted ? null : choice === 'allow_once' ? allowed : choice === 'reject' ? denied : null;
    send({ id: message.id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
  });

  function abort() {
    if (inTurn) {
      peer.send({ method: 'session/cancel', params: { sessionId } });
      cancelTimer = setTimeout(() => peer.kill('SIGKILL'), 2_000);
    } else peer.kill('SIGTERM');
  }

  signal.addEventListener('abort', abort, { once: true });
  try {
    const init = await peer.request('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name, version },
    });
    if (init?.protocolVersion !== 1) throw new Error('Antigravity did not negotiate ACP protocol version 1.');
    const capabilities = init.agentCapabilities ?? {};
    const params = { cwd, mcpServers: [] };
    let metadata;
    if (previousId) {
      const method = capabilities.sessionCapabilities?.resume ? 'session/resume'
        : capabilities.loadSession ? 'session/load' : null;
      if (!method) throw new Error('This Antigravity CLI cannot resume an existing session.');
      metadata = await peer.request(method, { ...params, sessionId: previousId });
      sessionId = previousId;
    } else {
      metadata = await peer.request('session/new', params);
      sessionId = metadata?.sessionId;
      if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) throw new Error('Antigravity did not return an ACP session ID.');
    }
    onSession(sessionId);
    await setMode(peer, sessionId, metadata, kind === 'delegate' ? 'default' : 'plan');
    signal.throwIfAborted();
    inTurn = true;
    const scope = kind === 'delegate'
      ? 'Implement the requested task in the current isolated worktree. Leave commits, merges, pushes and deployment to the caller. Report edits and test results.'
      : 'Discuss the request in plan mode. Do not edit files or run commands that change state.';
    onProgress('turn_started');
    const result = await peer.request('session/prompt', {
      sessionId, prompt: [{ type: 'text', text: `${scope}\n\n${task}` }],
    }, turnTimeout());
    inTurn = false;
    signal.throwIfAborted();
    if (result?.stopReason !== 'end_turn') throw new Error(`Antigravity stopped with reason: ${result?.stopReason ?? 'unknown'}.`);
    return { antigravity_session_id: sessionId, reply };
  } catch (error) {
    if (inTurn && !signal.aborted) peer.send({ method: 'session/cancel', params: { sessionId } });
    if (/authentication required/i.test(error.message)) {
      const auth = new Error('Authentication required. Sign in to the isolated Antigravity ACP profile shown by antigravity_ping.');
      auth.code = 'AGY_AUTH_REQUIRED';
      throw auth;
    }
    throw error;
  } finally {
    clearTimeout(cancelTimer);
    signal.removeEventListener('abort', abort);
    await peer.close();
  }
}
