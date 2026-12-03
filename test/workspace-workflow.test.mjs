import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { client, collabToolNames, entry, minimalEnv, reverseToolNames, toolNames } from './helpers.mjs';

function fixture(t) {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-workspace-flow-')));
  const project = join(temporary, 'project with spaces');
  const home = join(temporary, 'home');
  mkdirSync(project);
  mkdirSync(home);
  const env = {
    ...minimalEnv, HOME: home, GIT_CONFIG_NOSYSTEM: '1',
    CODEX_BRIDGE_COLLAB_DIR: join(temporary, 'shared'), CODEX_BRIDGE_STATE_DIR: join(temporary, 'dispatch'),
  };
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map(server => server.close()));
    rmSync(temporary, { recursive: true });
  });
  async function connect(actor) {
    const expectedTools = [...collabToolNames, ...(actor === 'codex' ? reverseToolNames : toolNames)];
    const server = client({ args: [entry, '--client', actor], expectedTools, env });
    servers.push(server);
    await server.handshake();
    return (name, args = {}) => server.tool(name, { workspace_path: project, ...args });
  }
  function git(...args) {
    return execFileSync('git', ['-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trimEnd();
  }
  return { project, connect, git };
}

test('a previewed local baseline pins the files a second client receives in its task worktree', async t => {
  const { project, connect, git } = fixture(t);
  mkdirSync(join(project, 'src'));
  const source = 'export const answer = 42;\n';
  writeFileSync(join(project, 'src', 'feature.mjs'), source);
  writeFileSync(join(project, 'notes.txt'), 'Concurrent local work\n');
  const lead = await connect('antigravity');
  const worker = await connect('codex');
  const inspect = await lead('collab_workspace_inspect');
  assert.equal(inspect.state, 'plain_directory');
  const files = ['src/feature.mjs'];
  const preview = await lead('collab_workspace_baseline', { action: 'preview', files });
  assert.ok(preview.preview_id);
  assert.equal(existsSync(join(project, '.git')), false);

  const baseline = await lead('collab_workspace_baseline', { action: 'create', files, preview_id: preview.preview_id });
  assert.equal(baseline.base_commit, git('rev-parse', 'HEAD'));
  assert.equal(git('remote'), '');
  assert.equal(git('ls-tree', '-r', '--name-only', 'HEAD'), files[0]);
  assert.equal(git('show', 'HEAD:src/feature.mjs'), source.trimEnd());

  const task_id = 'develop-feature';
  const task = await lead('collab_task_create', { task_id, brief: 'Develop the feature.', acceptance: 'Pass the unit test.' });
  assert.equal(task.base_commit, baseline.base_commit);
  await lead('collab_task_update', {
    task_id, expected_revision: task.revision, action: 'assign', agent: 'codex', note: 'Implement in the task worktree.',
  });
  const checkout = await worker('collab_task_checkout', { task_id });
  assert.equal(checkout.base_commit, baseline.base_commit);
  assert.equal(git('-C', checkout.worktree_path, 'rev-parse', 'HEAD'), baseline.base_commit);
  assert.equal(existsSync(join(checkout.worktree_path, 'notes.txt')), false);
  assert.equal(readFileSync(join(checkout.worktree_path, files[0]), 'utf8'), source);
  writeFileSync(join(checkout.worktree_path, files[0]), 'export const answer = 43;\n');
  assert.equal(readFileSync(join(project, files[0]), 'utf8'), source);
  assert.equal(readFileSync(join(project, 'notes.txt'), 'utf8'), 'Concurrent local work\n');
  assert.equal(git('rev-parse', 'HEAD'), baseline.base_commit);
});

test('a plain directory stays plain when the preview is missing, stale, or for different files', async t => {
  const { project, connect } = fixture(t);
  writeFileSync(join(project, 'a.txt'), 'before\n');
  writeFileSync(join(project, 'b.txt'), 'unchanged\n');
  const call = await connect('antigravity');
  const files = ['a.txt'];
  await assert.rejects(call('collab_workspace_baseline', { action: 'create', files }));
  const { preview_id } = await call('collab_workspace_baseline', { action: 'preview', files });
  await assert.rejects(call('collab_workspace_baseline', { action: 'create', files: ['b.txt'], preview_id }));
  writeFileSync(join(project, 'a.txt'), 'after!\n');
  await assert.rejects(call('collab_workspace_baseline', { action: 'create', files, preview_id }));
  assert.equal(existsSync(join(project, '.git')), false);
  assert.equal(readFileSync(join(project, 'a.txt'), 'utf8'), 'after!\n');
  assert.equal(readFileSync(join(project, 'b.txt'), 'utf8'), 'unchanged\n');
});

test('an existing parent repository keeps its staged and unstaged work during inspection and refused setup', async t => {
  const { project, connect, git } = fixture(t);
  const subfolder = join(project, 'component');
  mkdirSync(subfolder);
  const path = join(subfolder, 'active.txt');
  writeFileSync(path, 'initial\n');
  const call = await connect('codex');
  const selection = { workspace_path: subfolder, files: ['active.txt'] };
  const { preview_id } = await call('collab_workspace_baseline', { ...selection, action: 'preview' });
  git('init', '-q', '-b', 'main');
  const unborn = await call('collab_workspace_inspect', { workspace_path: subfolder });
  assert.equal(unborn.state, 'unborn_repository');
  assert.equal(unborn.repository_root, project);
  assert.equal(unborn.base_commit, null);
  git('add', '--', 'component/active.txt');
  git('commit', '-qm', 'Existing project');
  writeFileSync(path, 'staged edits\n');
  git('add', '--', 'component/active.txt');
  writeFileSync(path, 'ongoing edits\n');
  const index = join(project, '.git', 'index');
  const stagedIndex = readFileSync(index);
  const head = git('rev-parse', 'HEAD');
  const inspected = await call('collab_workspace_inspect', { workspace_path: subfolder });
  assert.equal(inspected.state, 'git_repository');
  assert.equal(inspected.repository_root, project);
  assert.equal(inspected.base_commit, head);
  await assert.rejects(call('collab_workspace_baseline', { ...selection, action: 'preview' }));
  await assert.rejects(call('collab_workspace_baseline', { ...selection, action: 'create', preview_id }));
  assert.equal(existsSync(join(subfolder, '.git')), false);
  assert.deepEqual(readFileSync(index), stagedIndex);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('show', ':component/active.txt'), 'staged edits');
  assert.equal(readFileSync(path, 'utf8'), 'ongoing edits\n');
});
