import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { callCollab } from '../server/collab-tools.mjs';
import { attention, taskSummary } from '../server/collab-workflow.mjs';
import { saveRevision } from '../server/collab-store.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Pilot', '-c', 'user.email=pilot@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixture(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'collab-workflow-')));
  const old = process.env.CODEX_BRIDGE_COLLAB_DIR;
  process.env.CODEX_BRIDGE_COLLAB_DIR = join(temp, 'state');
  t.after(() => {
    if (old === undefined) delete process.env.CODEX_BRIDGE_COLLAB_DIR;
    else process.env.CODEX_BRIDGE_COLLAB_DIR = old;
    rmSync(temp, { recursive: true });
  });
  const root = join(temp, 'project');
  mkdirSync(root);
  git(root, 'init', '-b', 'main');
  git(root, 'commit', '--allow-empty', '-m', 'Initial');
  const call = (actor, verb, task_id, args = {}, path = root) => callCollab(`collab_task_${verb}`, {
    workspace_path: path, ...(task_id && { task_id }), ...args,
  }, actor);
  const create = (id, args = {}, actor = 'antigravity') => call(actor, 'create', id, { brief: id, acceptance: 'Test the change.', ...args });
  const update = (id, action, revision, args = {}, actor = 'antigravity') => call(actor, 'update', id, {
    expected_revision: revision, action, note: action, ...args,
  });
  return { temp, root, call, create, update };
}

test('a receipt, overdue pickup and human blocker are visible across handoffs and reconnects', async t => {
  const { call, create, update } = fixture(t);
  await create('task');
  const assignment = await update('task', 'assign', 1, { agent: 'codex', pickup_timeout_ms: 25 });
  const initial = await call('dsh', 'get', 'task');
  assert.equal(attention(assignment, Date.parse(assignment.pickup.assigned_at)).state, 'awaiting_acknowledgement');
  assert.equal(initial.attention.actor, 'codex');
  const wait = await call('dsh', 'wait', 'task', { after_revision: assignment.revision, timeout_ms: 300 });
  assert.equal(wait.task.attention.state, 'pickup_overdue');
  assert.equal(wait.cursor, 2);
  assert.deepEqual(wait.events, []);
  assert.equal((await call('antigravity', 'list', null, { role: 'lead', attention_only: true })).total, 1);
  await assert.rejects(update('task', 'acknowledge', 2, {}, 'workbuddy'), /assigned/);
  const races = await Promise.allSettled([update('task', 'acknowledge', 2, {}, 'codex'), update('task', 'acknowledge', 2, {}, 'codex')]);
  assert.equal(races.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await call('dsh', 'get', 'task')).attention.state, 'acknowledged');
  await update('task', 'block', 3, { waiting_for: 'human', note: 'An API decision is needed.' }, 'codex');
  const blocked = await call('antigravity', 'list', null, { attention_only: true });
  assert.equal(blocked.tasks[0].attention.reason, 'An API decision is needed.');
  assert.equal(blocked.tasks[0].attention.state, 'needs_human');
  await update('task', 'human_intervention', 4, { note: 'Product owner selected v1.' });
  await assert.rejects(update('task', 'resume', 5, {}, 'workbuddy'), /assigned/);
  await update('task', 'resume', 5, {}, 'codex');
  assert.equal((await call('antigravity', 'list', null, { attention_only: true })).total, 0);
  await update('task', 'assign', 6, { agent: 'dsh' });
  assert.equal((await call('workbuddy', 'get', 'task')).attention.state, 'awaiting_acknowledgement');
  const summary = await call('workbuddy', 'summary', 'task', { baseline_elapsed_ms: 1000, baseline_reference: 'Prior task X, same acceptance criteria' });
  assert.equal(summary.metrics.recorded_human_interventions, 1);
  assert.equal(summary.metrics.assignment_to_recorded_merge_ms, null);
  assert.equal(summary.comparison.elapsed_ms_saved, null);
  assert.equal(attention({ status: 'implementing', implementer: 'codex' }).state, 'receipt_unknown');
});

test('parallel child worktrees stay independent and a dependent task requires its prerequisites in the base', async t => {
  const { call, create, update, root } = fixture(t);
  await create('release');
  await assert.rejects(create('stolen', { parent_task_id: 'release' }, 'dsh'), /current lead/);
  await Promise.all([create('api', { parent_task_id: 'release' }), create('docs', { parent_task_id: 'release' })]);
  const original = await create('ui', { parent_task_id: 'release', depends_on: ['api'] });
  await assert.rejects(create('ui', { parent_task_id: 'release', depends_on: ['docs'] }), /different task links/);
  await assert.rejects(create('self', { depends_on: ['self'] }), /distinct/);
  await assert.rejects(create('future', { depends_on: ['later'] }), /existing tasks/);
  assert.deepEqual((await create('external-consumer', { depends_on: ['api'] })).depends_on, ['api']);
  await assert.rejects(update('ui', 'assign', 1, { agent: 'workbuddy' }), /no verified merge/);
  await Promise.all([update('api', 'assign', 1, { agent: 'codex' }), update('docs', 'assign', 1, { agent: 'dsh' })]);
  const api = await call('codex', 'checkout', 'api');
  const docs = await call('dsh', 'checkout', 'docs');
  assert.notEqual(api.worktree_path, docs.worktree_path);
  assert.equal(git(api.worktree_path, 'rev-parse', 'HEAD'), original.base_commit);
  writeFileSync(join(api.worktree_path, 'api.txt'), '1.0\n');
  git(api.worktree_path, 'add', 'api.txt');
  git(api.worktree_path, 'commit', '-m', 'Implement API');
  const commit = git(api.worktree_path, 'rev-parse', 'HEAD');
  await update('api', 'submit', 2, { agent: 'workbuddy', commit, test_evidence: 'Verified API fixture' }, 'codex');
  await update('api', 'approve', 3, { commit }, 'workbuddy');
  await assert.rejects(update('ui', 'assign', 1, { agent: 'workbuddy' }), /no verified merge/);
  git(root, 'merge', '--ff-only', commit);
  await call('antigravity', 'deliver', 'api', { action: 'record_merge', expected_revision: 4, target_branch: 'main' });
  await assert.rejects(call('antigravity', 'update', 'ui', { action: 'assign', note: 'use stale checkout', expected_revision: 1, agent: 'dsh' }, docs.worktree_path), /containing/);
  const ready = await update('ui', 'assign', 1, { agent: 'dsh' });
  assert.equal(ready.created_base_commit, original.base_commit);
  assert.equal(ready.base_commit, commit);
  const ui = await call('dsh', 'checkout', 'ui');
  assert.equal(readFileSync(join(ui.worktree_path, 'api.txt'), 'utf8'), '1.0\n');
  const summary = await call('workbuddy', 'summary', 'release');
  assert.deepEqual(summary.tasks.map(task => task.task_id), ['release', 'api', 'docs', 'ui']);
  assert.deepEqual(summary.tasks.find(task => task.task_id === 'ui').pending_dependencies, []);
  assert.equal(summary.metrics.delivery_tasks_incomplete, 2);
});

test('pilot metrics read all revisions and count overlapping work once against the reported baseline', async t => {
  const { temp } = fixture(t);
  const repository = { tasks: join(temp, 'metrics') };
  let root;
  const start = Date.UTC(2026, 0, 1);
  async function history(id, actions, offset, parent) {
    let task;
    for (const [index, action] of actions.entries()) {
      task = { task_id: id, ...(parent && { parent_task_id: parent }), status: action === 'record_merge' ? 'merged' : 'ready',
        revision: index + 1, event: { action, at: new Date(start + offset + 1000 * index).toISOString() } };
      await saveRevision(join(repository.tasks, id), task);
    }
    return task;
  }
  root = await history('family', ['create'], 0);
  await history('first', ['create', 'assign', 'human_intervention', 'request_changes', ...Array(50).fill('progress'), 'record_merge'], 0, 'family');
  await history('second', ['create', 'assign', 'record_merge'], 40000, 'family');
  const report = await taskSummary(repository, root, { baseline_elapsed_ms: 60000, baseline_reference: 'reported single-agent comparison',
    baseline_agent: 'codex', baseline_rework_rounds: 3, baseline_human_interventions: 4 });
  assert.equal(report.metrics.assignment_to_recorded_merge_ms, 53000);
  assert.equal(report.metrics.recorded_human_interventions, 1);
  assert.equal(report.metrics.rework_rounds, 1);
  assert.equal(report.comparison.elapsed_ms_saved, 7000);
  assert.equal(report.comparison.fewer_rework_rounds, 2);
  assert.equal(report.comparison.fewer_recorded_human_interventions, 3);
});
