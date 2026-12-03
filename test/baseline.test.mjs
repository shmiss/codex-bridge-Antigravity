import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBaseline, previewBaseline } from '../server/workspace-baseline.mjs';

async function fixture(t) {
  const temp = await mkdtemp(join(tmpdir(), 'bridge-baseline-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'project');
  await mkdir(root);
  return { root, temp };
}

test('baselines honor ignore rules and reject symlinks, nested repositories and excluded local files', async t => {
  const { root, temp } = await fixture(t);
  await mkdir(join(root, 'nested', '.git'), { recursive: true });
  await writeFile(join(root, 'nested', 'test.js'), 'nested');
  await writeFile(join(root, '.gitignore'), '*.ignored\n');
  await writeFile(join(root, 'local.ignored'), 'ignored');
  await writeFile(join(root, '.env'), 'sensitive');
  await writeFile(join(temp, 'outside'), 'outside the workspace');
  await symlink(join(temp, 'outside'), join(root, 'linked'));
  await symlink(temp, join(root, 'outside-dir'));
  for (const file of ['nested/test.js', '../outside', 'outside-dir/outside', 'linked', 'nested', '.env', 'local.ignored']) {
    await assert.rejects(previewBaseline(root, [file]), undefined, file);
  }
  assert.ok(!(await readdir(root)).includes('.git'));
});

test('approved file set preserves literal names and simultaneous baseline creation cannot overwrite a repository', async t => {
  const { root } = await fixture(t);
  const names = ['*.txt', '--dry-run', 'tab\tname', 'line\nbreak'];
  for (const name of [...names, 'unselected.txt']) await writeFile(join(root, name), name);
  const preview = await previewBaseline(root, names);
  const attempts = await Promise.allSettled([
    createBaseline(root, names, preview.preview_id),
    createBaseline(root, [...names].reverse(), preview.preview_id),
  ]);
  const completed = attempts.filter(value => value.status === 'fulfilled').map(value => value.value);
  assert.ok(completed.length >= 1);
  const repeated = await createBaseline(root, names, preview.preview_id);
  assert.deepEqual(repeated, completed[0]);
  assert.ok(completed.every(result => result.base_commit === repeated.base_commit));
  const gitFiles = execFileSync('git', ['-C', root, 'ls-tree', '-rz', '--name-only', 'HEAD']).toString().split('\0').filter(Boolean);
  assert.deepEqual(gitFiles.sort(), names.sort());
  assert.equal(await readFile(join(root, 'unselected.txt'), 'utf8'), 'unselected.txt');
  assert.ok(!(await readdir(root)).some(name => name.startsWith('.codex-bridge-baseline-')));
});

test('preview and apply work with a read-only project TMPDIR and ignore inherited Git filters and index redirection', async t => {
  const { root, temp } = await fixture(t);
  const scratch = join(root, 'read-only-scratch');
  const config = join(temp, 'gitconfig');
  const index = join(temp, 'other-index');
  await mkdir(scratch, { mode: 0o500 });
  await writeFile(index, 'preserve index');
  await writeFile(config, '[filter "personal"]\n\tclean = false\n\trequired = true\n');
  await writeFile(join(root, '.gitattributes'), '*.js filter=personal\n');
  await writeFile(join(root, 'source.js'), 'line\r\n');
  const env = { GIT_CONFIG_GLOBAL: config, GIT_INDEX_FILE: index, TMPDIR: scratch };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const preview = await previewBaseline(root, ['source.js']);
    const result = await createBaseline(root, ['source.js'], preview.preview_id);
    assert.match(result.base_commit, /^[0-9a-f]{40,64}$/);
    assert.deepEqual(await readdir(scratch), []);
    assert.equal(await readFile(index, 'utf8'), 'preserve index');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await chmod(scratch, 0o700);
  }
});

test('an explicitly empty selection creates an empty initial commit and leaves existing files untracked', async t => {
  const { root } = await fixture(t);
  await writeFile(join(root, 'keep-local.txt'), 'local');
  const preview = await previewBaseline(root, []);
  assert.deepEqual(preview.files, []);
  assert.ok(!(await readdir(root)).includes('.git'));
  const result = await createBaseline(root, [], preview.preview_id);
  assert.equal(execFileSync('git', ['-C', root, 'ls-tree', '-r', result.base_commit]).length, 0);
  assert.equal(execFileSync('git', ['-C', root, 'status', '--porcelain']).toString(), '?? keep-local.txt\n');
});
