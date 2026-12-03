import { lstat, mkdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { binary } from './binaries.mjs';
import { runProcess } from './codex-runner.mjs';
import { worktreeHasDispatch } from './dispatch-store.mjs';

const treeDir = '.codex-worktrees';
const branchPrefix = 'codex-bridge/';
const patchLimit = 256 * 1024;
const pathspec = ['--', '.', `:(exclude,top)${treeDir}`];
const diffFlags = ['--no-ext-diff', '--no-textconv', '--no-color'];

export async function workspace(path) {
  if (!isAbsolute(path)) throw new Error('workspace_path must be an absolute directory.');
  const resolved = await realpath(path).catch(() => null);
  if (!resolved || !(await stat(resolved)).isDirectory()) throw new Error('workspace_path is not an accessible directory.');
  return resolved;
}

export async function git(cwd, args, signal, allowed = [0]) {
  const bin = binary('git');
  if (!bin) throw new Error('Git not found on this machine.');
  const result = await runProcess(bin, args, { cwd, signal, timeout: 20_000 });
  if (!allowed.includes(result.code)) {
    throw new Error(`Git ${args[0]} failed: ${result.stderr.trim().slice(0, 500) || `exit ${result.code}`}`);
  }
  return result;
}

export async function gitRoot(cwd, signal) {
  const result = await git(cwd, ['rev-parse', '--show-toplevel'], signal, [0, 128]);
  if (result.code === 0) return realpath(result.stdout.replace(/\n$/, ''));
  if (/not a git repository/i.test(result.stderr)) return null;
  throw new Error(`Unable to inspect the Git repository: ${result.stderr.trim().slice(0, 500)}`);
}

export const validSlug = slug => /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug);

export async function committedHead(root, signal) {
  const head = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], signal, [0, 1]);
  if (head.code !== 0) {
    throw new Error('This repository has no starting commit. Use collab_workspace_inspect and commit the files needed for isolated development in the existing repository.');
  }
  return head.stdout.trim();
}

async function safeTreeParent(parent, create = false) {
  if (create) await mkdir(parent).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const info = await lstat(parent).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info && !info.isDirectory()) throw new Error(`${treeDir} must be a real directory.`);
  return info ? realpath(parent) : parent;
}

export async function listWorktrees(root, signal, directory = join(root, treeDir)) {
  const parent = await safeTreeParent(directory);
  const { stdout } = await git(root, ['worktree', 'list', '--porcelain', '-z'], signal);
  return stdout.split('\0\0').flatMap(record => {
    const fields = record.split('\0');
    const path = fields.find(field => field.startsWith('worktree '))?.slice(9);
    const branch = fields.find(field => field.startsWith('branch refs/heads/'))?.slice(18);
    if (!path || !branch?.startsWith(branchPrefix)) return [];
    const slug = relative(parent, path);
    if (!validSlug(slug) || branch !== `${branchPrefix}${slug}`) return [];
    return [{ task_slug: slug, worktree_path: path, branch_name: branch }];
  });
}

export async function taskWorktree(root, slug, signal, base, directory = join(root, treeDir)) {
  const existing = (await listWorktrees(root, signal, directory)).find(tree => tree.task_slug === slug);
  if (existing) {
    if (await realpath(existing.worktree_path) !== existing.worktree_path) {
      throw new Error('Managed worktree path no longer points to its original directory.');
    }
    return existing;
  }
  const start = base ?? await committedHead(root, signal);
  const worktree_path = join(await safeTreeParent(directory, true), slug);
  const branch_name = branchPrefix + slug;
  await git(root, ['worktree', 'add', '-b', branch_name, '--', worktree_path, start], signal);
  return { task_slug: slug, worktree_path, branch_name };
}

export async function resolveCommit(root, ref, signal) {
  const { stdout } = await git(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], signal);
  return stdout.trim();
}

export async function diffBetween(root, base, head, signal) {
  const { stdout } = await git(root, ['diff', ...diffFlags, base, head, '--'], signal);
  return boundPatch(stdout);
}

function boundPatch(patch) {
  if (Buffer.byteLength(patch) > patchLimit) {
    throw new Error('Diff exceeds 256 KiB. Stage a smaller set or review a narrower branch.');
  }
  return patch;
}

async function untrackedDiff(root, signal) {
  const { stdout } = await git(root, ['ls-files', '--others', '--exclude-standard', '-z', ...pathspec], signal);
  let patch = '';
  for (const file of stdout.split('\0').filter(Boolean)) {
    const fileInfo = await lstat(join(root, file));
    if (!(fileInfo.isFile() || fileInfo.isSymbolicLink())) {
      throw new Error(`Cannot capture untracked entry ${JSON.stringify(file)}. Stage or exclude it first.`);
    }
    if (fileInfo.size > patchLimit) throw new Error(`Untracked entry ${JSON.stringify(file)} exceeds 256 KiB.`);
    patch = boundPatch(patch + (await git(root, ['diff', ...diffFlags, '--no-index', '--', '/dev/null', file], signal, [0, 1])).stdout);
  }
  return patch;
}

export async function reviewDiff(root, scope, baseRef, signal) {
  let args;
  if (scope === 'branch') {
    if (!baseRef) throw new Error('base_ref is required for branch review.');
    const base = await resolveCommit(root, baseRef, signal);
    args = [`${base}...HEAD`];
  } else if (scope === 'staged') {
    args = ['--cached'];
  } else {
    const head = await git(root, ['rev-parse', '--verify', 'HEAD'], signal, [0, 128]);
    if (head.code !== 0) {
      const staged = (await git(root, ['diff', ...diffFlags, '--cached', ...pathspec], signal)).stdout;
      const unstaged = (await git(root, ['diff', ...diffFlags, ...pathspec], signal)).stdout;
      return boundPatch(staged + unstaged + await untrackedDiff(root, signal));
    }
    args = ['HEAD'];
  }
  const { stdout } = await git(root, ['diff', ...diffFlags, ...args, ...pathspec], signal);
  return boundPatch(stdout + (scope === 'uncommitted' ? await untrackedDiff(root, signal) : ''));
}

export async function changedFiles(root, signal) {
  const { stdout } = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', ...pathspec], signal);
  return stdout.split('\0').filter(Boolean).map(entry => ({ status: entry.slice(0, 2), path: entry.slice(3) }));
}

export async function inspectWorktree(root, tree, signal) {
  const mainHead = await resolveCommit(root, 'HEAD', signal);
  const { stdout: base } = await git(tree.worktree_path, ['merge-base', mainHead, 'HEAD'], signal);
  const { stdout } = await git(tree.worktree_path, ['diff', ...diffFlags, base.trim(), ...pathspec], signal);
  return boundPatch(stdout + await untrackedDiff(tree.worktree_path, signal));
}

export async function cleanupWorktree(root, tree, signal) {
  const cwd = tree.worktree_path;
  if (worktreeHasDispatch(root, tree.task_slug)) return { removed: false, message: 'A background task still uses this worktree. Wait for it to finish or cancel it first.' };
  if (await realpath(cwd) !== cwd) throw new Error('Managed worktree path has changed.');
  const { stdout } = await git(cwd, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching'], signal);
  if (stdout) return { removed: false, message: 'Worktree has modified, untracked or ignored files. Preserve or remove them before cleanup.' };
  const head = await resolveCommit(cwd, 'HEAD', signal);
  const merged = await git(root, ['merge-base', '--is-ancestor', head, 'HEAD'], signal, [0, 1]);
  if (merged.code !== 0) return { removed: false, message: 'Worktree HEAD is not an ancestor of the workspace HEAD.' };
  await git(root, ['worktree', 'remove', '--', cwd], signal);
  return { removed: true, message: `Clean, merged worktree removed. Branch ${tree.branch_name} was retained.` };
}

export async function contextFiles(root, paths) {
  return Promise.all(paths.map(async file => {
    if (isAbsolute(file)) throw new Error('context_files must contain relative paths.');
    const target = await realpath(join(root, file)).catch(() => null);
    const rel = target && relative(root, target);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !(await stat(target)).isFile()) {
      throw new Error(`Context file is not a file inside the workspace: ${JSON.stringify(file)}`);
    }
    return rel;
  }));
}
