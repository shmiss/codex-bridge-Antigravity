import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { binary, childEnv } from './binaries.mjs';

const timeoutDefault = 600_000;
const outputLimit = 8 * 1024 * 1024;
export const sessionPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export const modelFields = {
  model: { type: 'string', minLength: 1, maxLength: 4096, description: 'Codex model ID. See codex_ping for the local catalog.' },
  reasoning_effort: {
    type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    description: 'Requested reasoning effort. Available levels depend on the model and installed CLI.',
  },
};

export function modelOverrides({ model, reasoning_effort }) {
  return { ...(model !== undefined && { model }), ...(reasoning_effort !== undefined && { reasoning_effort }) };
}

export function codexBinary() {
  const path = binary('codex', process.env.CODEX_BRIDGE_CODEX_BIN);
  if (!path) throw new Error('Codex CLI not found. Set CODEX_BRIDGE_CODEX_BIN to its absolute path.');
  return path;
}

export function runProcess(bin, args, { cwd, input, signal, timeout = timeoutDefault, onLine } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd, env: childEnv, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let failure;
    let killTimer;
    function killGroup(name) {
      if (!child.pid) return;
      try { process.kill(-child.pid, name); } catch (error) {
        if (error.code !== 'ESRCH') child.kill(name);
      }
    }
    function stop(error) {
      if (failure) return;
      failure = error;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), 350);
    }
    const abort = () => stop(new Error('Task cancelled.'));
    const timer = setTimeout(() => stop(new Error(`Task timed out after ${timeout} ms.`)), timeout);
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (failure) return;
      stdout += chunk;
      try {
        if (onLine) {
          const lines = stdout.split('\n');
          stdout = lines.pop();
          for (const line of lines) {
            if (line.length > outputLimit) throw new Error('Codex output line limit exceeded.');
            onLine(line);
          }
        }
        if (stdout.length > outputLimit) stop(new Error('Codex output limit exceeded.'));
      } catch (error) { stop(error); }
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
    child.stdin.on('error', () => {});
    child.once('error', error => { failure ??= error; });
    child.once('close', code => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      if (!failure && onLine && stdout) {
        try { onLine(stdout); } catch (error) { return reject(error); }
      }
      if (failure) {
        killGroup('SIGKILL');
        reject(failure);
      } else {
        resolve({ code, stdout, stderr });
      }
    });
    child.stdin.end(input);
  });
}

function errorHint(text) {
  if (/unauthorized|authentication|not logged in|\b401\b/i.test(text)) return 'Check Codex login and account access.';
  if (/rate limit|too many requests|\b429\b/i.test(text)) return 'The model is rate limited.';
  if (/network|connection|stream disconnected/i.test(text)) return 'Check model connectivity.';
  if (/sqlite|state runtime/i.test(text)) return 'Check whether the Codex process can write its session state.';
  if (/session.*not found|no .*session|thread.*not found/i.test(text)) return 'The previous session is unavailable.';
  return 'Run the equivalent Codex CLI command locally to inspect its diagnostics.';
}

export async function inspectCodex(cwd, signal) {
  const codex_bin = codexBinary();
  const git_bin = binary('git');
  const options = { cwd, signal, timeout: 5_000 };
  const [versionResult, login, catalog, git] = await Promise.allSettled([
    runProcess(codex_bin, ['--version'], options),
    runProcess(codex_bin, ['login', 'status'], options),
    runProcess(codex_bin, ['debug', 'models', '--bundled'], options),
    git_bin && runProcess(git_bin, ['--version'], options),
  ]);
  const version = versionResult.value?.stdout.trim() || null;
  const auth_ready = login.value?.code === 0;
  let models = [];
  let model_options = [];
  try {
    const parsed = JSON.parse(catalog.value.stdout);
    model_options = (Array.isArray(parsed) ? parsed : parsed.models)
      .filter(model => !model.visibility || model.visibility === 'list')
      .map(item => ({ model: item.slug ?? item.id, reasoning_levels: (item.supported_reasoning_levels ?? []).map(level => level.effort).filter(Boolean) }))
      .filter(item => typeof item.model === 'string');
    models = model_options.map(item => item.model);
  } catch { /* The model catalog is optional on older CLIs. */ }
  const ok = versionResult.value?.code === 0 && git.value?.code === 0;
  return {
    ok, codex_bin, version, auth_ready, git_bin, git_version: git.value?.stdout.trim(),
    models, model_options, model_catalog: models.length ? 'bundled; account availability may differ' : 'unavailable',
    message: !ok ? 'Codex or Git version check failed.' : auth_ready
      ? 'Codex and Git are available; local login was found.' : 'Codex and Git are available; check local Codex login.',
  };
}

export function execArgs({ cwd, sandbox, hasGit, sessionId, model, reasoning_effort, outputSchema }) {
  // CLI 0.169.1 exposes cwd and sandbox on exec, while resume exposes JSON and output schema.
  const args = ['--ask-for-approval', 'never', 'exec', '--cd', cwd, '--sandbox', sandbox];
  if (sessionId) args.push('resume');
  args.push('--json');
  if (!hasGit) args.push('--skip-git-repo-check');
  if (model) args.push('--model', model);
  if (reasoning_effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(reasoning_effort)}`);
  if (outputSchema) args.push('--output-schema', outputSchema);
  if (sessionId) args.push(sessionId);
  args.push('-');
  return args;
}

export function turnTimeout() {
  const configuredTimeout = Number(process.env.CODEX_BRIDGE_TIMEOUT_MS);
  return Number.isInteger(configuredTimeout) && configuredTimeout >= 100 && configuredTimeout <= 3_600_000
    ? configuredTimeout : timeoutDefault;
}

// The exec JSON stream omits settings in CLI 0.171. Read only this UUIDv7 thread's
// native rollout tail. Never substitute prompt text or requested flags for observed values.
async function observedSettings(id, cwd, started, finished) {
  if (id[14] !== '7') return null;
  const date = new Date(Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16));
  const pad = n => String(n).padStart(2, '0');
  const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join('-');
  const path = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions',
    ...day.split('-'), `rollout-${day}T${time}-${id}.jsonl`);
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const size = Math.min(stat.size, 2 * 1024 * 1024);
    const tail = Buffer.alloc(size);
    const { bytesRead } = await handle.read(tail, 0, size, stat.size - size);
    const lines = tail.toString('utf8', 0, bytesRead).split('\n');
    if (size < stat.size) lines.shift();
    const turns = new Map();
    for (const line of lines) {
      if (!line.includes('"turn_context"') && !line.includes('"task_started"') && !line.includes('"task_complete"')) continue;
      const row = JSON.parse(line);
      const at = Date.parse(row.timestamp);
      if (!(at >= started && at <= finished)) continue;
      const event = row.payload;
      if (!sessionPattern.test(event?.turn_id ?? '')) continue;
      if (row.type === 'event_msg' && event.type === 'task_started') turns.set(event.turn_id, {});
      const turn = turns.get(event?.turn_id);
      if (!turn) continue;
      if (row.type === 'turn_context' && event.cwd === cwd && typeof event.model === 'string') {
        turn.settings = { model: event.model, reasoning_effort: typeof event.effort === 'string' ? event.effort : null,
          source: 'codex_turn_context', turn_id: event.turn_id };
      }
      if (row.type === 'event_msg' && event.type === 'task_complete') turn.complete = true;
    }
    if (turns.size !== 1) return null;
    const [turn] = turns.values();
    return turn.complete ? turn.settings ?? null : null;
  } catch {
    return null; // Older CLI, different storage, missing/partial turn, or history unavailable.
  } finally {
    await handle?.close();
  }
}

export async function runCodex(options) {
  const started = Date.now();
  const timeout = turnTimeout();
  let id = options.sessionId;
  let reply = '';
  let completed = false;
  let failure = '';
  function onLine(line) {
    if (!line.trim()) return;
    let event;
    try { event = JSON.parse(line); } catch { throw new Error('Codex emitted invalid JSONL.'); }
    if (event.type === 'thread.started') id = event.thread_id;
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') reply = event.item.text;
    if (event.type === 'turn.completed') completed = true;
    if (event.type === 'turn.failed') failure = String(event.error?.message || 'Turn failed.');
    options.onEvent?.(event);
  }
  const { code, stderr } = await runProcess(codexBinary(), execArgs(options), {
    cwd: options.cwd, input: options.prompt, signal: options.signal, timeout, onLine,
  });
  if (code !== 0 || failure || !completed) {
    throw new Error(`Codex did not complete the turn (exit ${code ?? 'signal'}). ${errorHint(failure + stderr)}`);
  }
  if (!sessionPattern.test(id || '') || typeof reply !== 'string' || !reply.trim()) {
    throw new Error('Codex did not return a session ID and final message.');
  }
  const finished = Date.now();
  const model_settings = {
    requested: modelOverrides(options),
    observed: await observedSettings(id, options.cwd, started, finished),
  };
  return { session_id: id, reply, duration_ms: finished - started, model_settings };
}
