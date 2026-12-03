import { execFile } from 'node:child_process';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { binary } from './binaries.mjs';
import { baselineGitEnv, containsRepositoryMarker, isBaselinePathAllowed } from './workspace-baseline.mjs';
import { workspace } from './worktree-manager.mjs';

const pageSize = 100;
const byteLimit = 512 * 1024;

function readGit(cwd, args, signal, { allowed = [0], partial = false } = {}) {
  const bin = binary('git');
  if (!bin) throw new Error('Git is required to inspect the workspace.');
  return new Promise((resolve, reject) => {
    const child = execFile(bin, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd, env: baselineGitEnv, encoding: 'utf8', timeout: 10_000, maxBuffer: byteLimit, signal,
    }, (error, stdout, stderr) => {
      if (partial && error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return resolve({ stdout: stdout.slice(0, stdout.lastIndexOf('\0') + 1), truncated: true });
      }
      if (error && !allowed.includes(error.code)) {
        return reject(new Error(`Workspace inspection failed: ${stderr.trim().slice(0, 500) || error.message}`));
      }
      resolve({ stdout, stderr, code: error?.code ?? 0, truncated: false });
    });
    child.stdin.end();
  });
}

async function insideNestedRepo(cwd, directory, cache, signal) {
  if (cache.has(directory)) return cache.get(directory);
  const parent = dirname(directory);
  const nested = await insideNestedRepo(cwd, parent, cache, signal) || await containsRepositoryMarker(join(cwd, directory), signal);
  cache.set(directory, nested);
  return nested;
}

async function candidates(cwd, signal) {
  const temp = await realpath(tmpdir());
  const rel = relative(cwd, temp);
  if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    // A scratch Git directory here would be a write inside the inspected project.
    return { candidate_files: [], candidates_truncated: true };
  }
  const scratch = await mkdtemp(join(temp, 'bridge-inspect-'));
  try {
    await readGit(scratch, ['init', '--bare', '--template=', '--quiet', scratch], signal);
    const args = ['--git-dir', scratch, '--work-tree', cwd, 'ls-files', '--others',
      '--exclude-standard', '-z', '--exclude=node_modules/', '--exclude=.venv/',
      '--exclude=.git/', '--exclude=.codex-worktrees/', '--exclude=dist/', '--exclude=build/'];
    const result = await readGit(cwd, args, signal, { partial: true });
    const paths = result.stdout.split('\0').filter(Boolean);
    const candidate_files = [];
    const nested = new Map([['.', false]]);
    // Bound metadata reads even when most of the returned names are unsuitable.
    const scanLimit = 1024;
    for (const path of paths.slice(0, scanLimit)) {
      signal?.throwIfAborted();
      if (!isBaselinePathAllowed(path) || await insideNestedRepo(cwd, dirname(path), nested, signal)) continue;
      const entry = await lstat(join(cwd, path)).catch(cause => {
        if (cause.code === 'ENOENT') return null;
        throw cause;
      });
      if (entry?.isFile()) candidate_files.push(path);
      if (candidate_files.length > pageSize) break;
    }
    return {
      candidate_files: candidate_files.slice(0, pageSize),
      candidates_truncated: result.truncated || paths.length > scanLimit || candidate_files.length > pageSize,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function inspectWorkspace(path, signal) {
  const cwd = await workspace(path);
  const root = await readGit(cwd, ['rev-parse', '--show-toplevel'], signal, { allowed: [0, 128] });
  if (root.code !== 0) {
    if (!/not a git repository/i.test(root.stderr)) throw new Error(root.stderr.trim());
    for (let directory = cwd; ; directory = dirname(directory)) {
      const marker = await lstat(join(directory, '.git')).catch(cause => {
        if (cause.code === 'ENOENT') return null;
        throw cause;
      });
      if (marker) throw new Error(`An existing .git entry at ${directory} could not be opened as a worktree.`);
      if (directory === dirname(directory)) break;
    }
    return {
      workspace_path: cwd, state: 'plain_directory', repository_root: null, repository_scope: null,
      base_commit: null, can_isolate: false, pending_changes: [], pending_truncated: false,
      ...await candidates(cwd, signal),
      guidance: 'Read-only discussion works here. Synchronous direct delegation edits this folder. Preview and confirm a local baseline before isolated development.',
    };
  }
  const repository_root = await realpath(root.stdout.replace(/\n$/, ''));
  const head = await readGit(repository_root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], signal, { allowed: [0, 1] });
  const base_commit = head.code === 0 ? head.stdout.trim() : null;
  // Status can invoke clean filters (e.g. LFS) for changed tracked files.
  // Disable external filter drivers for this read-only preview.
  const filters = await readGit(repository_root, ['config', '--null', '--name-only', '--get-regexp',
    '^filter\\..*\\.(clean|process|required)$'], signal, { allowed: [0, 1] });
  const filterArgs = filters.stdout.split('\0').filter(Boolean).flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')]);
  const status = await readGit(repository_root, [...filterArgs, 'status', '--porcelain=v1', '-z',
    '--untracked-files=normal', '--ignore-submodules=dirty', '--no-renames', '--', '.', ':(exclude,top).codex-worktrees'], signal, { partial: true });
  const changes = status.stdout.split('\0').filter(Boolean);
  const repository_scope = relative(repository_root, cwd) || '.';
  const guidance = [
    ...(repository_scope === '.' ? [] : ['This folder belongs to a parent repository. Isolated worktrees cover that whole repository.']),
    base_commit ? 'A new isolated worktree starts at the recorded commit. Pending changes and untracked files stay in the current worktree.'
      : 'This repository has no commit. Commit the selected project files before isolated development.',
    ...(filterArgs.length ? ['External clean filters were disabled for inspection. Confirm filtered files with your normal Git tools.'] : []),
  ].join(' ');
  return {
    workspace_path: cwd, state: base_commit ? 'git_repository' : 'unborn_repository',
    repository_root, repository_scope, base_commit, can_isolate: Boolean(base_commit),
    pending_changes: changes.slice(0, pageSize).map(record => ({ status: record.slice(0, 2), path: record.slice(3) })),
    pending_truncated: status.truncated || changes.length > pageSize,
    candidate_files: [], candidates_truncated: false, guidance,
  };
}
