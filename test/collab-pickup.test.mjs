import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { callCollab } from '../server/collab-tools.mjs';

const command = fileURLToPath(new URL('../scripts/pickup.mjs', import.meta.url));
function fixture(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'pickup-cli-')));
  const root = join(temp, 'project');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=local@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'Initial');
  const env = { PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: temp, CODEX_BRIDGE_STATE_DIR: join(temp, 'dispatch'),
    CODEX_BRIDGE_AGY_PROFILE_DIR: join(temp, 'profile'), CODEX_BRIDGE_COLLAB_DIR: join(temp, 'shared'),
    CODEX_BRIDGE_TIMEOUT_MS: '12000', FIXTURE_TRACE: join(temp, 'trace'), FIXTURE_ACP_TRACE: join(temp, 'acp') };
  for (const name of ['codex', 'agy']) {
    const path = join(temp, name + '.mjs');
    copyFileSync(new URL(`./fixtures/${name}.mjs`, import.meta.url), path);
    chmodSync(path, 0o700);
    env[name === 'codex' ? 'CODEX_BRIDGE_CODEX_BIN' : 'CODEX_BRIDGE_AGY_BIN'] = path;
  }
  const saved = process.env.CODEX_BRIDGE_COLLAB_DIR;
  process.env.CODEX_BRIDGE_COLLAB_DIR = env.CODEX_BRIDGE_COLLAB_DIR;
  const processes = [];
  function run(actor = 'codex', flag) {
    const child = spawn(process.execPath, [command, actor, root, ...(flag ? [flag] : [])], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '', stderr = '';
    child.stdout.on('data', chunk => { text += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const finished = once(child, 'close').then(([code]) => { assert.equal(code, 0, stderr); return text.trim().split('\n').filter(Boolean).map(JSON.parse); });
    processes.push({ child, finished });
    return { child, finished };
  }
  t.after(async () => {
    processes.forEach(({ child }) => child.kill('SIGTERM'));
    await Promise.allSettled(processes.map(p => p.finished));
    if (saved === undefined) delete process.env.CODEX_BRIDGE_COLLAB_DIR;
    else process.env.CODEX_BRIDGE_COLLAB_DIR = saved;
    rmSync(temp, { recursive: true });
  });
  const call = (action, id, args = {}, actor = 'workbuddy') => callCollab('collab_task_' + action, { workspace_path: root, task_id: id, ...args }, actor);
  async function assign(id, agent, brief, settings = {}) {
    await call('create', id, { brief, acceptance: 'Keep work in this worktree.' });
    return call('update', id, { action: 'assign', agent, expected_revision: 1, note: 'Please implement.', ...settings });
  }
  return { env, root, run, git, call, assign };
}

test('two pickups select one worker, use the shared checkout, and leave a manual assignment alone', async t => {
  const { env, root, run, git, call, assign } = fixture(t);
  await assign('manual', 'codex', 'FIXTURE_WRITE');
  const manual = await call('checkout', 'manual', {}, 'codex');
  assert.equal((await call('get', 'manual')).attention.state, 'acknowledged');
  await assign('automatic', 'codex', 'FIXTURE_WRITE FIXTURE_SLOW', { model: 'fixture-model', reasoning_effort: 'high' });
  const pairs = await Promise.all([run().finished, run().finished]);
  assert.equal(pairs.reduce((sum, rows) => sum + rows.at(-1).processed, 0), 1);
  const state = await call('get', 'automatic');
  assert.equal(state.automatic_run.state, 'completed');
  assert.deepEqual(state.automatic_run.model_settings.requested, { model: 'fixture-model', reasoning_effort: 'high' });
  const traces = readFileSync(env.FIXTURE_TRACE, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(traces.length, 1);
  assert.equal(traces[0].cwd, state.automatic_run.worktree_path);
  assert.equal(state.automatic_run.changed_file_count, 1);
  const shared = await call('checkout', 'automatic', {}, 'codex');
  assert.equal(shared.worktree_path, traces[0].cwd);
  assert.equal(existsSync(join(root, 'fixture-result.txt')), false);
  assert.equal(existsSync(join(manual.worktree_path, 'fixture-result.txt')), false);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(state.status, 'implementing');
});

test('a running watcher fences manual checkout and reassignment until the backend processes have stopped', async t => {
  const { env, run, call, assign } = fixture(t);
  const worker = run('codex', '--watch');
  await assign('stop', 'codex', 'FIXTURE_WRITE FIXTURE_STALL');
  for (let i = 0; i < 100 && !existsSync(env.FIXTURE_TRACE); i++) await delay(50);
  assert.ok(existsSync(env.FIXTURE_TRACE));
  const { revision } = await call('get', 'stop');
  await assert.rejects(call('checkout', 'stop', {}, 'codex'), /automatic worker owns/);
  await assert.rejects(call('update', 'stop', { action: 'assign', agent: 'dsh', note: 'Transfer', expected_revision: revision }), /stop_pickup/);
  await call('update', 'stop', { action: 'stop_pickup', note: 'Stop and transfer', expected_revision: revision });
  let task;
  for (let i = 0; i < 100; i++) {
    task = await call('get', 'stop');
    if (task.automatic_run?.state === 'stopped') break;
    await delay(50);
  }
  assert.equal(task.automatic_run.state, 'stopped');
  const trace = JSON.parse(readFileSync(env.FIXTURE_TRACE, 'utf8').trim());
  for (const pid of [trace.pid, trace.leafPid]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.ok(existsSync(join(task.automatic_run.worktree_path, 'fixture-result.txt')));
  const transfer = await call('update', 'stop', { action: 'assign', agent: 'dsh', note: 'Transfer', expected_revision: task.revision });
  assert.equal(transfer.implementer, 'dsh');
  worker.child.kill('SIGTERM');
  await worker.finished;
});

test('Antigravity automatic pickup declines an ACP permission and records the need for an interactive decision', async t => {
  const { env, run, call, assign } = fixture(t);
  await assign('consent', 'antigravity', 'PERMISSION');
  const records = await run('antigravity').finished;
  assert.equal(records.at(-1).processed, 1);
  const task = await call('get', 'consent');
  assert.equal(task.automatic_run.state, 'needs_input');
  assert.equal(task.attention.state, 'needs_human');
  assert.equal(existsSync(join(task.automatic_run.worktree_path, 'approved.txt')), false);
  const choices = readFileSync(env.FIXTURE_ACP_TRACE, 'utf8').trim().split('\n').map(JSON.parse).filter(entry => entry.method === 'permission_result');
  assert.deepEqual(choices.map(entry => entry.option), ['reject-once']);
});
