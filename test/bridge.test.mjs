import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { client, minimalEnv } from './helpers.mjs';

const basedir = fileURLToPath(new URL('../', import.meta.url));
const fixtureScript = fileURLToPath(new URL('./fixtures/codex.mjs', import.meta.url));

function fixture(t, timeout = 5000) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codex-bridge-test-')));
  const fake = join(dir, 'codex.mjs');
  const trace = join(dir, 'trace.jsonl');
  const project = join(dir, 'workspace space');
  const state = join(dir, 'state');
  mkdirSync(project);
  copyFileSync(fixtureScript, fake);
  chmodSync(fake, 0o700);
  const env = { ...minimalEnv, PATH: `${dirname(process.execPath)}:${minimalEnv.PATH}`,
    CODEX_HOME: join(dir, 'provider-home'), FIXTURE_ROLLOUT: 'yes',
    CODEX_BRIDGE_CODEX_BIN: fake, CODEX_BRIDGE_STATE_DIR: state, CODEX_BRIDGE_TIMEOUT_MS: `${timeout}`, FIXTURE_TRACE: trace };
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(server => server.close()));
    rmSync(dir, { recursive: true });
  });
  return {
    project,
    start() { const server = client({ env }); clients.push(server); return server; },
    events() { return existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []; },
  };
}

function git(dir, ...args) {
  return execFileSync('/usr/bin/git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
}

test('manifest, server keys, skill frontmatter and rules comply with section 3', () => {
  const read = relative => readFileSync(join(basedir, relative), 'utf8');
  const manifest = JSON.parse(read('plugin.json'));
  assert.deepEqual(Object.keys(manifest).sort(), ['description', 'displayName', 'logo', 'name', 'suggestedPrompts', 'version']);
  assert.equal(manifest.name, 'codex-bridge');
  assert.ok(manifest.suggestedPrompts.length <= 3 && manifest.suggestedPrompts.every(prompt => typeof prompt === 'string'));
  assert.ok(!isAbsolute(manifest.logo) && /width="160" height="160"/.test(read(manifest.logo)));
  const config = JSON.parse(read('mcp_config.json'));
  assert.deepEqual(Object.keys(config), ['mcpServers']);
  assert.deepEqual(Object.keys(config.mcpServers), ['codex-bridge']);
  const allowed = 'command args env cwd url headers disabled variables'.split(' ');
  assert.ok(Object.keys(config.mcpServers['codex-bridge']).every(key => allowed.includes(key)));
  for (const skill of ['codex-collab', 'codex-review']) {
    assert.match(read(`skills/${skill}/SKILL.md`), new RegExp(`^---\\nname: ${skill}\\ndescription: >-\\n(?: +[^\\n]+\\n)+---\\n`));
  }
  const rules = read('rules/AGENTS.md');
  assert.ok(!rules.startsWith('---') && Buffer.byteLength(rules) < 1536);
});

test('minimum environment discovers real Codex and Git, and lists MCP tools within 500 ms', async t => {
  const started = performance.now();
  const server = client();
  t.after(() => server.close());
  const duration = await server.handshake(started);
  t.diagnostic(`initialize + tools/list: ${duration.toFixed(1)} ms`);
  assert.ok(duration < 500);
  const info = await server.tool('codex_ping', {});
  assert.ok(info.ok, JSON.stringify(info));
  assert.ok(isAbsolute(info.codex_bin) && isAbsolute(info.git_bin));
  assert.match(info.version, /codex-cli \d+/);
  assert.equal(typeof info.auth_ready, 'boolean');
  t.diagnostic(`${info.version}; ${info.git_version}; auth_ready=${info.auth_ready}; models=${info.models.length}`);
});

test('plain-directory edits require explicit in-place delegation and permit subsequent bound sessions', async t => {
  const env = fixture(t);
  const server = env.start();
  await server.handshake();
  const args = { workspace_path: env.project };
  await assert.rejects(server.tool('codex_discuss', { workspace_path: '.', prompt: 'a' }), /absolute/);
  for (const settings of [{}, { use_worktree: true }]) {
    await assert.rejects(server.tool('codex_delegate_task', { ...args, ...settings, task_brief: 'FIXTURE_WRITE' }), /use_worktree to false/);
  }
  assert.deepEqual(env.events(), []);
  assert.equal(existsSync(join(env.project, 'fixture-result.txt')), false);
  const first = await server.tool('codex_delegate_task', { ...args, task_brief: 'FIXTURE_WRITE', use_worktree: false });
  assert.match(first.message, /No Git repository/);
  assert.equal(first.change_tracking, 'unavailable');
  assert.equal(first.worktree_path, null);
  assert.equal(first.execution_path, env.project);
  assert.ok(existsSync(join(env.project, 'fixture-result.txt')));
  assert.deepEqual(await server.tool('codex_manage_worktrees', { ...args, action: 'list' }), {
    worktrees: [], message: 'No Git repository found; worktree operations are unavailable.',
  });
  await server.close();
  const restarted = env.start();
  await restarted.handshake();
  const resumed = await restarted.tool('codex_discuss', { ...args, prompt: 'second', session_id: first.session_id,
    context_files: ['fixture-result.txt'] });
  assert.equal(resumed.session_id, first.session_id);
  assert.deepEqual(resumed.referenced_files, ['fixture-result.txt']);
  const [initial, second] = env.events();
  assert.deepEqual(initial.args, ['--ask-for-approval', 'never', 'exec', '--cd', env.project, '--sandbox',
    'workspace-write', '--json', '--skip-git-repo-check', '-']);
  assert.deepEqual(second.args, ['--ask-for-approval', 'never', 'exec', '--cd', env.project, '--sandbox',
    'read-only', 'resume', '--json', '--skip-git-repo-check', first.session_id, '-']);
});

test('isolated delegation, diff scopes, resume and safe worktree cleanup use real Git', async t => {
  const env = fixture(t);
  const root = env.project;
  git(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, 'sample.txt'), 'original\n');
  git(root, 'add', 'sample.txt');
  git(root, 'commit', '-qm', 'Initial');
  const base = git(root, 'rev-parse', 'HEAD');
  const server = env.start();
  await server.handshake();
  const args = { workspace_path: root };
  const discussion = await server.tool('codex_discuss', { ...args, prompt: 'Plan' });
  const task = await server.tool('codex_delegate_task', { ...args, task_brief: 'FIXTURE_WRITE', task_slug: 'tests', session_id: discussion.session_id });
  assert.equal(task.session_id, discussion.session_id);
  assert.equal(task.worktree_path, join(root, '.codex-worktrees', 'tests'));
  assert.equal(task.branch_name, 'codex-bridge/tests');
  assert.deepEqual(task.changed_files, [{ path: 'fixture-result.txt', status: '??' }]);
  assert.ok(!existsSync(join(root, 'fixture-result.txt')));
  assert.equal(env.events().at(-1).cwd, task.worktree_path);
  assert.ok(!env.events().at(-1).args.includes('--skip-git-repo-check'));
  assert.equal((await server.tool('codex_manage_worktrees', { ...args, action: 'list' })).worktrees.length, 1);
  const diff = await server.tool('codex_manage_worktrees', { ...args, action: 'diff', task_slug: 'tests' });
  assert.match(diff.diff, /worktree edit/);
  const clean = () => server.tool('codex_manage_worktrees', { ...args, action: 'cleanup', task_slug: 'tests' });
  assert.equal((await clean()).removed, false);
  git(task.worktree_path, 'add', 'fixture-result.txt');
  git(task.worktree_path, 'commit', '-qm', 'Worktree edit');
  assert.equal((await clean()).removed, false);

  writeFileSync(join(root, 'sample.txt'), 'staged\n');
  git(root, 'add', 'sample.txt');
  writeFileSync(join(root, 'sample.txt'), 'unstaged\n');
  writeFileSync(join(root, 'other.txt'), 'new untracked\n');
  const staged = await server.tool('codex_review_diff', { ...args, diff_scope: 'staged' });
  assert.equal(staged.verdict, 'request_changes');
  assert.equal(staged.findings[0].line, 1);
  assert.match(env.events().at(-1).input, /\+staged/);
  assert.doesNotMatch(env.events().at(-1).input, /\+unstaged|new untracked/);
  await server.tool('codex_review_diff', { ...args, diff_scope: 'uncommitted', session_id: staged.session_id });
  assert.match(env.events().at(-1).input, /\+unstaged/);
  assert.match(env.events().at(-1).input, /\+new untracked/);
  assert.ok(env.events().at(-1).args.includes('--output-schema'));
  git(root, 'merge', '--ff-only', task.branch_name);
  const branch = await server.tool('codex_review_diff', { ...args, diff_scope: 'branch', base_ref: base });
  assert.equal(branch.verdict, 'request_changes');
  assert.match(env.events().at(-1).input, /worktree edit/);
  assert.doesNotMatch(env.events().at(-1).input, /new untracked/);
  assert.equal((await clean()).removed, true);
  assert.ok(!existsSync(task.worktree_path));
  assert.ok(git(root, 'rev-parse', task.branch_name));
});

async function waitForStart(env) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const event = env.events().at(-1);
    if (event?.leafPid) return event;
    await delay(15);
  }
  throw new Error('Fixture Codex did not start.');
}

async function assertStopped({ pid, leafPid }) {
  const alive = id => {
    try { process.kill(id, 0); return true; } catch (error) {
      if (error.code !== 'ESRCH') throw error;
      return false;
    }
  };
  for (let attempt = 0; attempt < 70 && (alive(pid) || alive(leafPid)); attempt++) await delay(15);
  assert.equal(alive(pid), false, `process ${pid} is gone`);
  assert.equal(alive(leafPid), false, `process ${leafPid} is gone`);
}

test('timeout reaps a stubborn Codex process and its descendant', async t => {
  const env = fixture(t, 2_500);
  const server = env.start();
  await server.handshake();
  const pending = assert.rejects(server.tool('codex_discuss', { workspace_path: env.project, prompt: 'FIXTURE_STALL' }), /timed out/);
  const event = await waitForStart(env);
  await pending;
  await assertStopped(event);
});

test('stdin disconnect reaps an in-flight Codex process and its descendant', async t => {
  const env = fixture(t);
  const server = env.start();
  await server.handshake();
  const pending = assert.rejects(server.tool('codex_discuss', { workspace_path: env.project, prompt: 'FIXTURE_STALL' }), /closed/);
  const event = await waitForStart(env);
  assert.deepEqual(await server.close(), [0, null]);
  await pending;
  await assertStopped(event);
});

async function poll(server, session_id, request_id, done, cursor = 0) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const state = await server.tool('codex_wait', { session_id, request_id, cursor, timeout_ms: 250 });
    if (done(state)) return state;
    cursor = state.cursor;
  }
  throw new Error(`Timed out waiting for dispatch ${request_id}.`);
}

const terminal = state => ['succeeded', 'failed', 'aborted'].includes(state.status);

test('async dispatch is idempotent across clients and drains its queue after reconnect', async t => {
  const env = fixture(t);
  const a = env.start();
  const b = env.start();
  await Promise.all([a.handshake(), b.handshake()]);
  const args = { workspace_path: env.project, request_id: 'first', task: 'FIXTURE_SLOW' };
  const [first, duplicate] = await Promise.all([a.tool('codex_start', args), b.tool('codex_start', args)]);
  assert.equal(first.session_id, duplicate.session_id);
  assert.ok(['queued', 'running'].includes(first.status));
  const { session_id } = first;
  await assert.rejects(a.tool('codex_start', { ...args, task: 'different prompt' }), /already belongs/);
  const send = { session_id, request_id: 'second', task: 'Follow up' };
  const second = await b.tool('codex_send', send);
  assert.equal(second.status, 'queued');
  await a.tool('codex_send', send);
  await assert.rejects(b.tool('codex_send', { ...send, task: 'different prompt' }), /already belongs/);

  const progress = await poll(a, session_id, 'first', state => state.events.some(event => event.type === 'codex_session_started'));
  assert.equal(progress.status, 'running');
  await Promise.all([a.close(), b.close()]);
  const reopened = env.start();
  await reopened.handshake();
  const finished = await poll(reopened, session_id, 'first', terminal, progress.cursor);
  assert.equal(finished.status, 'succeeded');
  assert.ok(finished.events.every(event => event.cursor > progress.cursor));
  assert.equal(finished.result.reply, 'initial fixture response');
  const next = await poll(reopened, session_id, 'second', terminal);
  assert.equal(next.status, 'succeeded');
  assert.equal(next.result.reply, 'continued fixture response');
  assert.equal(next.codex_session_id, finished.codex_session_id);
  assert.equal(env.events().length, 2);
});

test('async cancellation stops an isolated running task and skips a cancelled queued turn', async t => {
  const env = fixture(t);
  git(env.project, 'init', '-q', '-b', 'main');
  writeFileSync(join(env.project, 'baseline.txt'), 'baseline\n');
  git(env.project, 'add', 'baseline.txt');
  git(env.project, 'commit', '-qm', 'Initial');
  const server = env.start();
  await server.handshake();
  const { session_id } = await server.tool('codex_start', {
    workspace_path: env.project, request_id: 'develop', kind: 'delegate', task: 'FIXTURE_WRITE FIXTURE_STALL',
  });
  const running = await poll(server, session_id, 'develop', state => state.events.some(event => event.type === 'turn_started'));
  assert.ok(running.worktree_path);
  assert.ok(running.events.some(event => event.type === 'worktree_ready') || running.branch_name);
  assert.ok(!existsSync(join(env.project, 'fixture-result.txt')));
  const cleanup = await server.tool('codex_manage_worktrees', {
    workspace_path: env.project, action: 'cleanup', task_slug: basename(running.worktree_path),
  });
  assert.equal(cleanup.removed, false);
  assert.match(cleanup.message, /background task/);
  await server.tool('codex_send', { session_id, request_id: 'skip', task: 'Queued Codex prompt' });
  assert.equal((await server.tool('codex_cancel', { session_id, request_id: 'skip' })).cancellation_requested, true);
  const cancel = await server.tool('codex_cancel', { session_id, request_id: 'develop' });
  assert.ok(cancel.cancellation_requested || cancel.status === 'aborted');
  const result = await poll(server, session_id, 'develop', terminal);
  assert.equal(result.status, 'aborted');
  assert.equal(result.worktree_path, running.worktree_path);
  assert.ok(existsSync(join(result.worktree_path, 'fixture-result.txt')));
  assert.equal((await poll(server, session_id, 'skip', terminal)).status, 'aborted');
  assert.equal(env.events().length, 1);
  await assertStopped(env.events()[0]);
});

test('async writes require Git and a failed turn preserves the worktree for inspection', async t => {
  const env = fixture(t);
  const server = env.start();
  await server.handshake();
  const args = { workspace_path: env.project, request_id: 'failure', kind: 'delegate', task: 'FIXTURE_WRITE FIXTURE_FAIL' };
  await assert.rejects(server.tool('codex_start', args), /requires a Git repository/);
  assert.deepEqual(env.events(), []);
  git(env.project, 'init', '-q', '-b', 'main');
  await assert.rejects(server.tool('codex_start', args), /no starting commit/);
  await assert.rejects(server.tool('codex_delegate_task', { workspace_path: env.project, task_brief: 'FIXTURE_WRITE' }), /no starting commit/);
  assert.deepEqual(env.events(), []);
  assert.equal(existsSync(join(env.project, '.codex-worktrees')), false);
  git(env.project, 'commit', '-qm', 'Initial', '--allow-empty');
  const { session_id } = await server.tool('codex_start', args);
  const failure = await poll(server, session_id, 'failure', terminal);
  assert.equal(failure.status, 'failed');
  assert.match(failure.error.message, /did not complete/);
  assert.ok(failure.codex_session_id);
  assert.ok(existsSync(join(failure.worktree_path, 'fixture-result.txt')));
  assert.ok(!existsSync(join(env.project, 'fixture-result.txt')));
});

test('Codex direct tools persist requested settings and report only matched native turn metadata', async t => {
  const env = fixture(t);
  const server = env.start();
  await server.handshake();
  git(env.project, 'init', '-q', '-b', 'main');
  git(env.project, 'commit', '-qm', 'Base', '--allow-empty');
  const args = { workspace_path: env.project };
  const settings = { model: 'gpt-6.2-sol', reasoning_effort: 'high' };
  await assert.rejects(server.tool('codex_discuss', { ...args, prompt: 'invalid', reasoning_effort: 'invented' }), /reasoning_effort/);
  const first = await server.tool('codex_discuss', { ...args, ...settings, prompt: 'FIXTURE_SETTINGS' });
  assert.deepEqual(first.model_settings.requested, settings);
  assert.equal(first.model_settings.observed.model, 'fixture-runtime-model');
  assert.equal(first.model_settings.observed.reasoning_effort, 'medium');
  assert.equal(first.model_settings.observed.source, 'codex_turn_context');
  await server.close();
  const reopened = env.start();
  await reopened.handshake();
  const second = await reopened.tool('codex_delegate_task', {
    ...args, session_id: first.session_id, reasoning_effort: 'max', task_brief: 'FIXTURE_WRITE',
  });
  assert.deepEqual(second.model_settings, { requested: { ...settings, reasoning_effort: 'max' }, observed: null });
  writeFileSync(join(env.project, 'change.txt'), 'test');
  const review = await reopened.tool('codex_review_diff', { ...args, ...settings });
  assert.deepEqual(review.model_settings, { requested: settings, observed: null });
  const calls = env.events().map(event => event.args);
  for (const [i, effort] of ['high', 'max', 'high'].entries()) {
    assert.equal(calls[i][calls[i].indexOf('--model') + 1], settings.model);
    assert.equal(calls[i][calls[i].indexOf('-c') + 1], 'model_reasoning_effort="' + effort + '"');
  }
  assert.ok(calls[1].includes('resume'));
});

test('queued Codex turns inherit overrides in execution order and reject changed idempotent requests', async t => {
  const env = fixture(t);
  const server = env.start();
  await server.handshake();
  const initial = { workspace_path: env.project, request_id: 'model-initial', task: 'FIXTURE_SLOW', model: 'gpt-6.2-astra', reasoning_effort: 'medium' };
  const { session_id } = await server.tool('codex_start', initial);
  await assert.rejects(server.tool('codex_start', { ...initial, reasoning_effort: 'high' }), /already belongs/);
  const next = { session_id, request_id: 'model-next', task: 'switch', reasoning_effort: 'high' };
  await server.tool('codex_send', next);
  await server.tool('codex_send', next);
  await assert.rejects(server.tool('codex_send', { ...next, model: 'gpt-6.2-sol' }), /already belongs/);
  await server.tool('codex_send', { session_id, request_id: 'model-last', task: 'continue' });
  const states = [];
  for (const id of ['model-initial', 'model-next', 'model-last']) states.push(await poll(server, session_id, id, terminal));
  assert.deepEqual(states.map(state => state.model_settings.requested), [
    { model: 'gpt-6.2-astra', reasoning_effort: 'medium' },
    { model: 'gpt-6.2-astra', reasoning_effort: 'high' },
    { model: 'gpt-6.2-astra', reasoning_effort: 'high' },
  ]);
  assert.ok(states.every(state => state.status === 'succeeded' && state.model_settings.observed === null));
  assert.equal(env.events().length, 3);
});
