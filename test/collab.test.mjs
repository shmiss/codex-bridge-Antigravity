import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { client, collabToolNames, minimalEnv, reverseToolNames, toolNames } from './helpers.mjs';

const configScript = fileURLToPath(new URL('../scripts/client-config.mjs', import.meta.url));
const identities = ['antigravity', 'dsh', 'codex', 'workbuddy'];

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Bridge Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function init(dir) {
  mkdirSync(dir);
  git(dir, 'init', '-b', 'main');
  writeFileSync(join(dir, 'sum.mjs'), 'export const sum = (a, b) => a + b;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'Initial fixture');
}

function runUnitTest(cwd) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const stdout = execFileSync(process.execPath, ['--test', 'sum.test.mjs'], { cwd, env, encoding: 'utf8' });
  assert.match(stdout, /^# pass 1$/m);
}

function fixture(t) {
  const originalPath = mkdtempSync(join(tmpdir(), 'bridge-collab-'));
  const temporary = realpathSync(originalPath);
  const root = join(temporary, 'project with spaces');
  const other = join(temporary, 'other project');
  init(root);
  init(other);
  const env = { ...minimalEnv, CODEX_BRIDGE_COLLAB_DIR: join(originalPath, 'state') };
  const servers = [];
  function open(identity) {
    // Exercise the real WorkBuddy config producer for the fourth entry point.
    const transport = identity === 'workbuddy' ? JSON.parse(execFileSync(process.execPath, [configScript, identity], { env })).mcpServers.multi_agent_bridge : null;
    const server = client({
      ...(transport ? { command: transport.command, args: transport.args } : {
        args: [fileURLToPath(new URL('../server/index.mjs', import.meta.url)), '--client', identity],
      }), env,
      expectedTools: [...collabToolNames, ...(identity === 'codex' ? [] : toolNames), ...(identity === 'antigravity' ? [] : reverseToolNames)],
    });
    servers.push(server);
    return {
      handshake: server.handshake, close: server.close,
      task(action, args = {}, workspace_path = root) {
        return server.tool(`collab_task_${action}`, { workspace_path, ...(action !== 'list' && { task_id: 'add-sum-test' }), ...args });
      },
    };
  }
  t.after(async () => {
    await Promise.all(servers.map(server => server.close()));
    rmSync(temporary, { recursive: true });
  });
  return { root, other, open };
}

test('four MCP clients share one task through lead transfer, isolated Git work and independent review', async t => {
  const { root, other, open } = fixture(t);
  const [antigravity, dsh, codex, workbuddy] = identities.map(open);
  await Promise.all([antigravity, dsh, codex, workbuddy].map(peer => peer.handshake()));
  const base = git(root, 'rev-parse', 'HEAD');
  const task = await antigravity.task('create', { brief: 'Add a unit test for addition.', acceptance: 'node --test passes' });
  assert.equal(task.base_commit, base);
  assert.deepEqual(await dsh.task('list', {}, other), { tasks: [], total: 0 });
  await assert.rejects(dsh.task('update', { expected_revision: 1, action: 'assign', agent: 'codex', note: 'Unauthorized' }), /Only the lead/);
  await antigravity.task('update', { expected_revision: 1, action: 'handoff', agent: 'workbuddy', note: 'WorkBuddy leads the handoff.' });
  await workbuddy.task('update', { expected_revision: 2, action: 'handoff', agent: 'dsh', note: 'DSH leads implementation.' });
  await dsh.task('update', { expected_revision: 3, action: 'assign', agent: 'codex', note: 'Write the test in the task worktree.' });
  assert.equal((await dsh.task('list', { role: 'lead' })).total, 1);
  assert.equal((await codex.task('list', { role: 'implementer' })).total, 1);
  assert.equal((await workbuddy.task('list', { role: 'implementer' })).total, 0);
  await assert.rejects(workbuddy.task('checkout'), /Only the assigned implementer/);
  const { worktree_path } = await codex.task('checkout');
  assert.equal((await codex.task('checkout', {}, worktree_path)).worktree_path, worktree_path);
  assert.equal((await workbuddy.task('get', {}, worktree_path)).lead, 'dsh');
  writeFileSync(join(worktree_path, 'sum.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { sum } from './sum.mjs';
test('adds two numbers', () => assert.equal(sum(2, 3), 5));
`);
  runUnitTest(worktree_path);
  git(worktree_path, 'add', 'sum.test.mjs');
  git(worktree_path, 'commit', '-m', 'Test addition');
  const commit = git(worktree_path, 'rev-parse', 'HEAD');
  await assert.rejects(codex.task('update', {
    expected_revision: 4, action: 'submit', commit, agent: 'codex', note: 'Unit test', test_evidence: '1 passed',
  }), /never assigned implementation/);
  await codex.task('update', { expected_revision: 4, action: 'submit', commit, agent: 'workbuddy', note: 'Added test.', test_evidence: 'node --test sum.test.mjs: 1 passed' });
  assert.equal((await codex.task('list', { role: 'implementer' })).total, 0);
  assert.equal((await workbuddy.task('list', { role: 'reviewer' })).total, 1);
  const diff = await workbuddy.task('diff');
  assert.equal(diff.commit, commit);
  assert.match(diff.diff, /\+test\('adds two numbers'/);
  await assert.rejects(codex.task('update', { expected_revision: 5, action: 'approve', commit, note: 'Self-approval' }), /assigned reviewer/);
  await assert.rejects(workbuddy.task('update', { expected_revision: 5, action: 'approve', commit: base, note: 'Wrong commit' }), /exact submitted commit/);
  runUnitTest(worktree_path);
  await workbuddy.task('update', { expected_revision: 5, action: 'approve', commit, note: 'Verified exact diff; reran node --test, 1 passed.' });
  const renewed = open('codex');
  await renewed.handshake();
  const final = await renewed.task('get');
  assert.equal(final.status, 'approved');
  assert.equal(final.submission.commit, commit);
  assert.deepEqual(final.events.map(({ actor }) => actor), ['antigravity', 'antigravity', 'workbuddy', 'dsh', 'codex', 'workbuddy']);
  const unread = await renewed.task('wait', { after_revision: 4 });
  assert.deepEqual(unread.events.map(({ revision, action }) => [revision, action]), [[5, 'submit'], [6, 'approve']]);
  assert.equal(unread.cursor, 6);
  assert.equal((await workbuddy.task('list', { role: 'reviewer' })).total, 0);
  assert.equal(git(root, 'rev-parse', 'HEAD'), base);
  assert.equal(git(root, 'status', '--porcelain'), '');
  git(root, 'merge', '--ff-only', commit);
  runUnitTest(root);
});

test('task wait wakes on handoff and replays ordered event pages after reconnect', async t => {
  const { open, other } = fixture(t);
  const codex = open('codex');
  const workbuddy = open('workbuddy');
  await Promise.all([codex.handshake(), workbuddy.handshake()]);
  await codex.task('create', { brief: 'Watch task progress.', acceptance: 'Ordered revisions survive reconnect.' });
  const unchanged = await workbuddy.task('wait', { after_revision: 1, timeout_ms: 30 });
  assert.deepEqual(unchanged.events, []);
  assert.equal(unchanged.cursor, 1);
  await assert.rejects(workbuddy.task('wait', { after_revision: 2 }), /ahead of this task/);
  await assert.rejects(workbuddy.task('wait', { after_revision: 0 }, other), /No task with this ID/);
  const waiting = workbuddy.task('wait', { after_revision: 1, timeout_ms: 2_000 });
  await delay(60);
  await codex.task('update', { expected_revision: 1, action: 'handoff', agent: 'workbuddy', note: 'Ready for WorkBuddy.' });
  const change = await waiting;
  assert.equal(change.task.lead, 'workbuddy');
  assert.deepEqual(change.events.map(({ revision, action }) => [revision, action]), [[2, 'handoff']]);

  for (let revision = 2; revision < 52; revision++) {
    await workbuddy.task('update', { expected_revision: revision, action: 'progress', note: `Progress ${revision}` });
  }
  await workbuddy.close();
  const renewed = open('workbuddy');
  await renewed.handshake();
  const first = await renewed.task('wait', { after_revision: 0 });
  assert.equal(first.task.revision, 52);
  assert.equal(first.has_more, true);
  assert.equal(first.cursor, 50);
  assert.deepEqual(first.events.map(({ revision }) => revision), Array.from({ length: 50 }, (_, index) => index + 1));
  const second = await renewed.task('wait', { after_revision: first.cursor });
  assert.equal(second.has_more, false);
  assert.equal(second.cursor, 52);
  assert.deepEqual(second.events.map(({ revision }) => revision), [51, 52]);
});

test('parallel retries cannot create duplicate tasks or overwrite a concurrent revision', async t => {
  const { open } = fixture(t);
  const a = open('codex');
  const b = open('codex');
  await Promise.all([a.handshake(), b.handshake()]);
  const initial = { brief: 'Test a concurrent claim', acceptance: 'One lead transfer wins' };
  const created = await Promise.all([a.task('create', initial), b.task('create', initial)]);
  assert.equal(created[0].task_slug, created[1].task_slug);
  await assert.rejects(a.task('create', { ...initial, brief: 'Changed task' }), /different creator or brief/);
  const results = await Promise.allSettled([a.task('update', {
    expected_revision: 1, action: 'handoff', agent: 'workbuddy', note: 'First handoff',
  }), b.task('update', { expected_revision: 1, action: 'handoff', agent: 'dsh', note: 'Second handoff' })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(results.find(result => result.status === 'rejected').reason.message, /revision changed/);
  const final = await a.task('get');
  assert.equal(final.revision, 2);
  assert.equal(final.events.length, 2);
});
