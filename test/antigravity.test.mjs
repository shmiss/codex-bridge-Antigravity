import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { client, entry, minimalEnv, reverseToolNames } from './helpers.mjs';

const fake = fileURLToPath(new URL('./fixtures/agy.mjs', import.meta.url));

function fixture(t, extras = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codex-bridge-reverse-')));
  const agy = join(dir, 'agy.mjs');
  const tracePath = join(dir, 'trace.jsonl');
  const project = join(dir, 'project');
  const profile = join(dir, 'profile');
  copyFileSync(fake, agy);
  chmodSync(agy, 0o700);
  mkdirSync(project);
  const env = {
    ...minimalEnv, PATH: `${dirname(process.execPath)}:${minimalEnv.PATH}`, CODEX_BRIDGE_AGY_BIN: agy,
    CODEX_BRIDGE_STATE_DIR: join(dir, 'state'), CODEX_BRIDGE_AGY_PROFILE_DIR: profile,
    CODEX_BRIDGE_TIMEOUT_MS: '8000', FIXTURE_ACP_TRACE: tracePath, ...extras,
  };
  const launched = [];
  t.after(async () => {
    await Promise.all(launched.map(bridge => bridge.close()));
    rmSync(dir, { recursive: true });
  });
  return {
    project, profile,
    start() {
      const bridge = client({ args: [entry, '--backend', 'antigravity'], env, expectedTools: reverseToolNames });
      launched.push(bridge);
      return bridge;
    },
    trace() { return readFileSync(tracePath, 'utf8').trim().split('\n').map(JSON.parse); },
  };
}

async function until(bridge, ids, condition) {
  let cursor = 0;
  for (let attempt = 0; attempt < 40; attempt++) {
    const state = await bridge.tool('antigravity_wait', { ...ids, cursor, timeout_ms: 250 });
    if (condition(state)) return state;
    if (['succeeded', 'aborted', 'failed'].includes(state.status)) throw new Error(JSON.stringify(state));
    cursor = state.cursor;
  }
  throw new Error(`Timed out waiting for ${ids.request_id}`);
}

const terminal = state => ['succeeded', 'aborted', 'failed'].includes(state.status);

test('reverse MCP exposes Antigravity tools and resumes the same ACP session across reconnect', async t => {
  const env = fixture(t);
  const bridge = env.start();
  await bridge.handshake();
  const ping = await bridge.tool('antigravity_ping', {});
  assert.equal(ping.version, '1.5.5');
  assert.deepEqual(ping.login_args, ['acp', '--gemini-dir', env.profile, '--login']);
  await assert.rejects(bridge.tool('codex_discuss', { workspace_path: env.project, prompt: 'Test' }), /Unknown tool/);
  const turn = await bridge.tool('antigravity_start', {
    workspace_path: env.project, request_id: 'initial', task: 'MARKER:ACP_BRIDGE_123',
  });
  const { session_id, request_id } = turn;
  await bridge.tool('antigravity_send', { session_id, request_id: 'followup', task: 'RECALL' });
  await bridge.close();
  const resumed = env.start();
  await resumed.handshake();
  const first = await until(resumed, { session_id, request_id }, terminal);
  const second = await until(resumed, { session_id, request_id: 'followup' }, terminal);
  assert.equal(first.result.reply, 'ACP_BRIDGE_123');
  assert.equal(second.result.reply, first.result.reply);
  assert.equal(first.antigravity_session_id, second.antigravity_session_id);
  const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
  assert.deepEqual(env.trace().find(item => item.method === 'initialize').clientInfo,
    { name: manifest.name, version: manifest.version });
  assert.ok(env.trace().some(item => item.method === 'session/resume' && item.sessionId === first.antigravity_session_id));
  assert.ok(env.trace().filter(item => item.method === 'session/prompt').every(item => item.mode === 'plan'));
  await resumed.tool('antigravity_send', { session_id, request_id: 'request-permission', task: 'PERMISSION' });
  const permission = await until(resumed, { session_id, request_id: 'request-permission' }, terminal);
  assert.equal(permission.result.reply, 'permission denied');
  assert.equal(env.trace().find(item => item.method === 'permission_result').option, 'reject-once');
  assert.ok(!existsSync(join(env.project, 'approved.txt')));
});

test('reverse development exposes one-time permission and isolates the edit in a worktree', async t => {
  const env = fixture(t);
  const bridge = env.start();
  await bridge.handshake();
  const args = { workspace_path: env.project, request_id: 'edit', kind: 'delegate', task: 'PERMISSION' };
  await assert.rejects(bridge.tool('antigravity_start', args), /requires a Git repository/);
  execFileSync('/usr/bin/git', ['init', '-q', '-b', 'main'], { cwd: env.project });
  execFileSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-qm', 'Initial'], { cwd: env.project });
  const { session_id, request_id } = await bridge.tool('antigravity_start', args);
  const ids = { session_id, request_id };
  const waiting = await until(bridge, ids, state => state.status === 'needs_input');
  assert.deepEqual(waiting.needs_input.choices, ['allow_once', 'reject']);
  assert.deepEqual(waiting.needs_input.paths, [join(waiting.worktree_path, 'approved.txt')]);
  assert.ok(!existsSync(join(waiting.worktree_path, 'approved.txt')));
  await assert.rejects(bridge.tool('antigravity_reply', { ...ids, input_id: 'wrong-id', decision: 'allow_once' }), /no longer available/);
  await bridge.close();

  const resumed = env.start();
  await resumed.handshake();
  const reply = { ...ids, input_id: waiting.needs_input.input_id, decision: 'allow_once' };
  assert.equal((await resumed.tool('antigravity_reply', reply)).reply_accepted, true);
  const done = await until(resumed, ids, terminal);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.result.reply, 'permission granted once');
  assert.deepEqual(done.result.changed_files, [{ path: 'approved.txt', status: '??' }]);
  assert.ok(!existsSync(join(env.project, 'approved.txt')));
  assert.equal((await resumed.tool('antigravity_reply', reply)).reply_accepted, true);
  await assert.rejects(resumed.tool('antigravity_reply', { ...reply, decision: 'reject' }), /no longer available/);

  await resumed.tool('antigravity_send', { session_id, request_id: 'cancel', task: 'PERMISSION' });
  const cancelIds = { session_id, request_id: 'cancel' };
  const pending = await until(resumed, cancelIds, state => state.status === 'needs_input');
  await resumed.tool('antigravity_cancel', cancelIds);
  const stopped = await until(resumed, cancelIds, terminal);
  assert.equal(stopped.status, 'aborted');
  assert.equal(stopped.needs_input, null);
  assert.equal(stopped.worktree_path, pending.worktree_path);
  assert.ok(env.trace().some(item => item.method === 'session/cancel'));
});

test('missing isolated Antigravity login produces a terminal authentication error', async t => {
  const env = fixture(t, { FIXTURE_ACP_AUTH_REQUIRED: '1' });
  const bridge = env.start();
  await bridge.handshake();
  const { session_id, request_id } = await bridge.tool('antigravity_start', {
    workspace_path: env.project, request_id: 'before-login', task: 'Test',
  });
  const failed = await until(bridge, { session_id, request_id }, terminal);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, 'AGY_AUTH_REQUIRED');
  assert.ok(!env.trace().some(item => item.method === 'session/prompt'));
});
