import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, existsSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { materializeCommit } from '../server/collab-evidence.mjs';
import { callCollab } from '../server/collab-tools.mjs';

function fixture(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-delivery-')));
  const root = join(temp, 'main');
  mkdirSync(root);
  const oldStore = process.env.CODEX_BRIDGE_COLLAB_DIR;
  process.env.CODEX_BRIDGE_COLLAB_DIR = join(temp, 'records');
  t.after(() => {
    if (oldStore === undefined) delete process.env.CODEX_BRIDGE_COLLAB_DIR;
    else process.env.CODEX_BRIDGE_COLLAB_DIR = oldStore;
    rmSync(temp, { recursive: true, force: true });
  });
  function git(cwd, ...args) {
    return execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
    { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  }
  git(root, 'init', '--quiet', '-b', 'main');
  git(root, 'commit', '--allow-empty', '-qm', 'Baseline');
  function call(tool, actor, args = {}) {
    return callCollab('collab_task_' + tool, { workspace_path: root, task_id: 'example', ...args }, actor);
  }
  async function submitted(recipe, code, name = 'example.test.mjs') {
    await call('create', 'dsh', { brief: 'Add a test', acceptance: 'Check this SHA', required_check: recipe });
    await call('update', 'dsh', { action: 'assign', expected_revision: 1, agent: 'codex', note: 'build' });
    const { worktree_path, branch_name } = await call('checkout', 'codex');
    writeFileSync(join(worktree_path, name), code);
    git(worktree_path, 'add', '--', name);
    git(worktree_path, 'commit', '-qm', 'Add unit test');
    const commit = git(worktree_path, 'rev-parse', 'HEAD');
    await call('update', 'codex', { action: 'submit', expected_revision: 2, agent: 'workbuddy', note: 'review', commit, test_evidence: 'Self report' });
    return { worktree_path, branch_name, commit };
  }
  return { root, temp, git, call, submitted };
}

test('a required check pins real output and cannot approve another commit; delivery observes merge provenance and protects dirty worktrees', async t => {
  const { root, git, call, submitted } = fixture(t);
  const { worktree_path, commit, branch_name } = await submitted('git-diff-check', 'bad whitespace \n');
  const approve = (expected_revision, sha) => call('update', 'workbuddy', { action: 'approve', note: 'reviewed', commit: sha, expected_revision });
  const deliver = (action, expected_revision, fields = {}, actor = 'dsh') => call('deliver', actor, { action, expected_revision, ...fields });
  await assert.rejects(approve(3, commit), /machine check/);
  const failed = await deliver('verify', 3, {}, 'workbuddy');
  assert.equal(failed.checks['git-diff-check'].passed, false);
  assert.match(failed.checks['git-diff-check'].output_tail, /trailing whitespace/);
  assert.equal((await deliver('verify', 3, {}, 'workbuddy')).revision, 4);
  await assert.rejects(approve(4, commit), /machine check/);
  await call('update', 'workbuddy', { action: 'request_changes', expected_revision: 4, commit, note: 'fix it' });
  writeFileSync(join(worktree_path, 'example.test.mjs'), 'fixed\n');
  git(worktree_path, 'commit', '-qam', 'Correct the test');
  const sha = git(worktree_path, 'rev-parse', 'HEAD');
  await call('update', 'codex', { action: 'submit', expected_revision: 5, agent: 'workbuddy', note: 'revised', commit: sha, test_evidence: 'fixed' });
  await assert.rejects(approve(6, sha), /machine check/);
  const result = await deliver('verify', 6);
  assert.equal(result.checks['git-diff-check'].passed, true);
  assert.equal(result.checks['git-diff-check'].commit, sha);
  await approve(7, sha);
  await assert.rejects(deliver('record_merge', 8, { target_branch: branch_name }), /integration branch/);
  await assert.rejects(deliver('record_merge', 8, { target_branch: 'main' }), /does not contain/);
  git(root, 'commit', '--allow-empty', '-qm', 'Concurrent work');
  git(root, 'merge', '-q', '--no-ff', '-m', 'Merge approved change', sha);
  const integration = git(root, 'rev-parse', 'HEAD');
  git(root, 'commit', '--allow-empty', '-qm', 'Later main work');
  const main = git(root, 'rev-parse', 'HEAD');
  await assert.rejects(deliver('record_merge', 8, { target_branch: 'main' }, 'codex'), /lead/);
  const recorded = await deliver('record_merge', 8, { target_branch: 'main' });
  assert.equal(recorded.delivery.approved_commit, sha);
  assert.equal(recorded.delivery.integration_commit, integration);
  assert.equal(recorded.delivery.target_head, main);
  await assert.rejects(deliver('archive', 9), /clean/);
  git(worktree_path, 'commit', '--allow-empty', '-qm', 'Unsubmitted work');
  await assert.rejects(deliver('cleanup', 9), /HEAD differs/);
  // Restore only the disposable test branch to the verified commit.
  git(worktree_path, 'reset', '--soft', sha);
  writeFileSync(join(worktree_path, '.private'), 'retain');
  await assert.rejects(deliver('cleanup', 9), /untracked/);
  assert.equal(readFileSync(join(worktree_path, '.private'), 'utf8'), 'retain');
  unlinkSync(join(worktree_path, '.private'));
  const cleaned = await deliver('cleanup', 9);
  assert.equal(cleaned.delivery.cleanup_outcome, 'removed');
  assert.equal(existsSync(worktree_path), false);
  assert.equal(git(root, 'rev-parse', branch_name), sha);
  assert.equal((await deliver('cleanup', 9)).revision, 10);
  const archived = await deliver('archive', 10);
  assert.equal(archived.status, 'archived');
  assert.equal((await deliver('archive', 10)).revision, 11);
  assert.equal((await call('get', 'codex')).checks['git-diff-check'].commit, sha);
  assert.equal(git(root, 'rev-parse', 'HEAD'), main);
});

test('the test snapshot preserves committed tests and bytes despite archive and working tree settings', async t => {
  const { root, temp, git } = fixture(t);
  writeFileSync(join(root, '.gitattributes'), 'hidden.test.mjs export-ignore\nversion.txt export-subst\n');
  writeFileSync(join(root, 'hidden.test.mjs'), 'throw Error("must run");\n');
  writeFileSync(join(root, 'version.txt'), '$Format:%H$');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'Export-sensitive files');
  const commit = git(root, 'rev-parse', 'HEAD');
  writeFileSync(join(root, 'hidden.test.mjs'), '// working copy changed');
  const out = join(temp, 'snapshot');
  mkdirSync(out);
  await materializeCommit(root, commit, out);
  assert.equal(readFileSync(join(out, 'hidden.test.mjs'), 'utf8'), 'throw Error("must run");\n');
  assert.equal(readFileSync(join(out, 'version.txt'), 'utf8'), '$Format:%H$');
});

test('macOS runs exact committed Node tests with blocked external access and refuses an export-ignored failing test', {
  skip: process.env.CODEX_BRIDGE_TEST_MACOS_SANDBOX !== '1' && 'Set CODEX_BRIDGE_TEST_MACOS_SANDBOX=1 on a Mac that permits sandbox-exec.',
}, async t => {
  const { temp, root, call, submitted, git } = fixture(t);
  const sentinel = join(temp, 'private outside checkout');
  writeFileSync(sentinel, 'preserved');
  const { commit } = await submitted('node-test-macos', `
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import test from 'node:test';
test('unit result', () => assert.equal(2 + 3, 5));
test('file boundary', () => {
  assert.throws(() => readFileSync(${JSON.stringify(sentinel)}), { code: 'EPERM' });
  assert.throws(() => writeFileSync(${JSON.stringify(sentinel)}, 'unexpected'), { code: 'EPERM' });
});
test('network boundary', async () => {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', error => error.code === 'EPERM' || error.code === 'EACCES' ? resolve() : reject(error));
    server.listen(0, '127.0.0.1', () => { server.close(); reject(new Error('Unexpected network access')); });
  });
});\n`);
  const state = await call('deliver', 'workbuddy', { action: 'verify', expected_revision: 3 });
  const receipt = state.checks['node-test-macos'];
  assert.equal(receipt.passed, true, JSON.stringify(receipt));
  assert.equal(receipt.counts.pass, 3);
  assert.equal(receipt.commit, commit);
  assert.equal(readFileSync(sentinel, 'utf8'), 'preserved');
  await call('update', 'workbuddy', { action: 'approve', expected_revision: 4, commit, note: 'Checked test receipt' });
  await call('update', 'dsh', { action: 'handoff', expected_revision: 5, agent: 'antigravity', note: 'Handle delivery' });
  git(root, 'merge', '--ff-only', commit);
  const merged = await call('deliver', 'antigravity', { action: 'record_merge', expected_revision: 6, target_branch: 'main' });
  assert.equal(merged.delivery.integration_commit, commit);
  t.diagnostic('Observed ' + receipt.counts.pass + ' passing tests on ' + commit + '; receipt ' + receipt.output_sha256);

  const task_id = 'exported-failure';
  await call('create', 'dsh', { task_id, brief: 'Check all committed tests', acceptance: 'Every test passes', required_check: 'node-test-macos' });
  await call('update', 'dsh', { task_id, action: 'assign', expected_revision: 1, agent: 'codex', note: 'build' });
  const tree = (await call('checkout', 'codex', { task_id })).worktree_path;
  writeFileSync(join(tree, '.gitattributes'), 'hidden.test.mjs export-ignore\n');
  writeFileSync(join(tree, 'hidden.test.mjs'), "import test from 'node:test';\ntest('hidden regression', () => { throw Error('expected failure'); });\n");
  git(tree, 'add', '.');
  git(tree, 'commit', '-qm', 'Failure omitted from normal exports');
  const failingCommit = git(tree, 'rev-parse', 'HEAD');
  await call('update', 'codex', { task_id, action: 'submit', expected_revision: 2, agent: 'workbuddy', note: 'review', commit: failingCommit, test_evidence: 'Self report' });
  const failing = (await call('deliver', 'workbuddy', { task_id, action: 'verify', expected_revision: 3 })).checks['node-test-macos'];
  assert.equal(failing.passed, false);
  assert.equal(failing.counts.fail, 1);
  assert.match(failing.output_tail, /hidden regression/);
  await assert.rejects(call('update', 'workbuddy', { task_id, action: 'approve', expected_revision: 4, commit: failingCommit, note: 'Reject gate' }), /machine check/);
  t.diagnostic('Hidden regression executed on ' + failingCommit + '; required approval gate refused.');
});
