import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectWorkspace } from '../server/workspace-inspect.mjs';

async function fixture(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'bridge-inspect-test-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const folder = join(temp, 'project');
  await mkdir(folder);
  return { temp, folder };
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
}

test('plain folder preflight previews bounded nonignored files and leaves the project untouched', async t => {
  const { temp, folder } = await fixture(t);
  await mkdir(join(folder, 'nested'));
  git(join(folder, 'nested'), 'init', '--quiet');
  git(folder, 'init', '--bare', '--quiet', 'archived-repo');
  await writeFile(join(folder, 'nested', 'inner.txt'), 'separate project');
  await mkdir(join(folder, 'src'));
  await writeFile(join(folder, 'src', 'ok.js'), 'export default 1;\n');
  await writeFile(join(folder, '.gitignore'), 'hidden-*\n');
  await writeFile(join(folder, '.env'), 'PRIVATE');
  await writeFile(join(folder, 'hidden-config'), 'PRIVATE');
  await symlink(join(temp, 'outside'), join(folder, 'link.txt'));
  const before = await readdir(folder);
  const result = await inspectWorkspace(folder);
  assert.equal(result.state, 'plain_directory');
  assert.equal(result.can_isolate, false);
  assert.equal(result.repository_root, null);
  assert.equal(result.candidates_truncated, false);
  assert.deepEqual(result.candidate_files.sort(), ['.gitignore', 'src/ok.js']);
  assert.deepEqual(await readdir(folder), before);

  for (let i = 0; i < 110; i++) await writeFile(join(folder, `source-${i}.js`), '');
  const limited = await inspectWorkspace(folder);
  assert.equal(limited.candidate_files.length, 100);
  assert.equal(limited.candidates_truncated, true);
});

test('existing parent repo reports unborn and committed state without refreshing the index', async t => {
  const { folder } = await fixture(t);
  await mkdir(join(folder, 'component'));
  git(folder, 'init', '-b', 'main', '--quiet');
  await writeFile(join(folder, 'component', 'code.js'), 'first');
  git(folder, 'add', '--', 'component/code.js');
  const indexPath = join(folder, '.git', 'index');
  const unbornIndex = await readFile(indexPath);
  const unborn = await inspectWorkspace(join(folder, 'component'));
  assert.equal(unborn.state, 'unborn_repository');
  assert.equal(unborn.repository_scope, 'component');
  assert.equal(unborn.can_isolate, false);
  assert.equal(unborn.repository_root, folder);
  assert.equal(unborn.base_commit, null);
  assert.deepEqual(unborn.pending_changes, [{ status: 'A ', path: 'component/code.js' }]);
  assert.deepEqual(await readFile(indexPath), unbornIndex);
  git(folder, 'commit', '--quiet', '-m', 'baseline');
  await writeFile(join(folder, 'component', 'code.js'), 'changed');
  await writeFile(join(folder, 'new.txt'), 'untracked');
  const originalIndex = await readFile(indexPath);
  const originalMtime = (await stat(indexPath, { bigint: true })).mtimeNs;
  const ready = await inspectWorkspace(join(folder, 'component'));
  assert.equal(ready.state, 'git_repository');
  assert.equal(ready.can_isolate, true);
  assert.equal(ready.repository_root, folder);
  assert.equal(ready.base_commit, git(folder, 'rev-parse', 'HEAD'));
  assert.deepEqual(ready.pending_changes, [
    { status: ' M', path: 'component/code.js' }, { status: '??', path: 'new.txt' },
  ]);
  assert.deepEqual(await readFile(indexPath), originalIndex);
  assert.equal((await stat(indexPath, { bigint: true })).mtimeNs, originalMtime);
  await assert.rejects(lstat(join(folder, 'component', '.git')), { code: 'ENOENT' });
});

test('read-only status does not invoke a configured filter', async t => {
  const { folder } = await fixture(t);
  git(folder, 'init', '-b', 'main', '--quiet');
  await writeFile(join(folder, '.gitattributes'), '*.txt filter=marker\n');
  await writeFile(join(folder, 'input.txt'), 'first');
  git(folder, 'add', '--', '.gitattributes', 'input.txt');
  git(folder, 'commit', '--quiet', '-m', 'baseline');
  git(folder, 'config', 'filter.marker.clean', 'touch filter-was-run && cat');
  await writeFile(join(folder, 'input.txt'), 'second version');
  const result = await inspectWorkspace(folder);
  assert.equal(result.state, 'git_repository');
  assert.deepEqual(result.pending_changes, [{ status: ' M', path: 'input.txt' }]);
  await assert.rejects(lstat(join(folder, 'filter-was-run')), { code: 'ENOENT' });
});

test('a damaged Git directory is reported and left in place', async t => {
  const { folder } = await fixture(t);
  await mkdir(join(folder, '.git'));
  await assert.rejects(inspectWorkspace(folder), /existing .git entry/);
  assert.deepEqual(await readdir(join(folder, '.git')), []);
});
