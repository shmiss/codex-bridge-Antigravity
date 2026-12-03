import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { binary, bins } from './binaries.mjs';
import { workspace } from './worktree-manager.mjs';

const execute = promisify(execFile);
const receiptName = 'codex-bridge-baseline.json';
export const baselineGitEnv = {
  PATH: bins.join(delimiter), LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
};
const excludedNames = new Set([
  '.git', '.aws', '.ssh', '.gnupg', '.npmrc', '.pypirc', '.netrc', '.kube', '.ds_store',
  '.codex-worktrees', 'node_modules', '.venv', '__pycache__', '.next', '.cache', 'dist', 'build', 'coverage',
  'credentials.json', 'service-account.json', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
]);

export function isBaselinePathAllowed(path) {
  if (typeof path !== 'string' || !path || path.length > 4096 || path.includes('\0') || isAbsolute(path)) return false;
  return path.toLowerCase().split('/').every(part =>
    part && part !== '.' && part !== '..' && !part.endsWith('.git') && !excludedNames.has(part) &&
    !/^\.env(?:\.|$)/.test(part) && !/\.(?:pem|key|p12|pfx)$/.test(part) && !part.startsWith('.codex-bridge-baseline-'));
}

function selectedFiles(files) {
  if (!Array.isArray(files) || files.length > 256 || !files.every(isBaselinePathAllowed)) {
    throw new Error('Select up to 256 eligible workspace-relative file paths. Directories, credentials and generated files are excluded.');
  }
  if (new Set(files).size !== files.length) throw new Error('Select each baseline file once.');
  return [...files].sort();
}

async function info(path) {
  try { return await lstat(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function containsRepositoryMarker(directory, signal) {
  if (await info(join(directory, '.git'))) return true;
  if (!(await info(join(directory, 'HEAD')))?.isFile() || !(await info(join(directory, 'objects')))?.isDirectory() ||
      !(await info(join(directory, 'refs')))?.isDirectory()) return false;
  return (await git(directory, ['rev-parse', '--is-bare-repository'], signal)).trim() === 'true';
}

async function git(cwd, args, signal, input) {
  const bin = binary('git');
  if (!bin) throw new Error('Git not found on this machine.');
  const command = execute(bin, ['--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: baselineGitEnv, signal, timeout: 30000, maxBuffer: 4 * 1024 * 1024,
  });
  command.child.stdin.on('error', () => {});
  command.child.stdin.end(input);
  return (await command).stdout;
}

async function assertPlain(root, signal) {
  for (let dir = root; ; dir = dirname(dir)) {
    if (await info(join(dir, '.git'))) throw new Error('A Git repository or .git entry already exists here or in a parent directory.');
    if (dir === dirname(dir)) break;
  }
  // A bare repository can have a HEAD and objects directory without a .git entry.
  try { await git(root, ['rev-parse', '--git-dir'], signal); } catch (error) {
    if (error.code === 128 && error.stderr.includes('not a git repository')) return;
    throw error;
  }
  throw new Error('A Git repository already exists here or in a parent directory.');
}

async function fingerprintFiles(root, files, signal) {
  const identity = await lstat(root, { bigint: true });
  const hash = createHash('sha256').update(JSON.stringify([root, String(identity.dev), String(identity.ino)]));
  const checkedDirectories = new Set();
  for (const file of files) {
    signal?.throwIfAborted();
    let dir = root;
    for (const part of file.split('/').slice(0, -1)) {
      dir = join(dir, part);
      if (checkedDirectories.has(dir)) continue;
      if (!(await lstat(dir)).isDirectory() || await containsRepositoryMarker(dir, signal)) {
        throw new Error('Baseline files must stay inside the project, outside symlinks and nested repositories.');
      }
      checkedDirectories.add(dir);
    }
    const path = join(root, file);
    if (!(await lstat(path)).isFile() || await realpath(path) !== path) throw new Error('Select regular files inside the workspace without symlinks.');
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) throw new Error('Select regular files only.');
      const digest = createHash('sha256');
      for await (const chunk of handle.createReadStream({ autoClose: false, signal })) digest.update(chunk);
      const after = await handle.stat({ bigint: true });
      if (before.size !== after.size || before.mode !== after.mode || before.mtimeNs !== after.mtimeNs) {
        throw new Error('A file changed while preparing the baseline. Preview again.');
      }
      hash.update(JSON.stringify([file, Boolean(after.mode & 0o111n), digest.digest('hex')]));
    } finally { await handle.close(); }
  }
  return hash;
}

async function existingReceipt(root, files, previewId) {
  const metadata = join(root, '.git');
  if (!(await info(metadata))?.isDirectory()) return null;
  const receipt = join(metadata, receiptName);
  if (!(await info(receipt))?.isFile()) return null;
  let value;
  try { value = JSON.parse(await readFile(receipt, 'utf8')); } catch { return null; }
  if (value?.workspace_path === root && value.preview_id === previewId && JSON.stringify(value.files) === JSON.stringify(files)
      && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value.base_commit)) return value;
  return null;
}

async function snapshot(root, files, repository, signal) {
  const hash = await fingerprintFiles(root, files, signal);
  await git(root, [...repository, 'read-tree', '--empty'], signal);
  if (files.length) {
    await git(root, [...repository, 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], signal, files.join('\0') + '\0');
  }
  const entries = (await git(root, [...repository, 'ls-files', '--stage', '-z'], signal)).split('\0').filter(Boolean);
  const added = entries.map(entry => {
    if (!/^100(?:644|755) [0-9a-f]+ 0\t/.test(entry)) throw new Error('Only regular files may enter the baseline.');
    return entry.slice(entry.indexOf('\t') + 1);
  }).sort();
  if (JSON.stringify(added) !== JSON.stringify(files)) throw new Error('Git staged a different set of files. Preview the workspace again.');
  const tree = (await git(root, [...repository, 'write-tree'], signal)).trim();
  return hash.update(tree).digest('hex');
}

async function scratchParent(root, applying) {
  const temp = await realpath(tmpdir());
  const rel = relative(root, temp);
  const tempIsOutside = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  if (!tempIsOutside && root === dirname(root)) throw new Error('Choose a project folder below the filesystem root.');
  const parent = tempIsOutside ? temp : dirname(root);
  if (applying && (await lstat(parent)).dev !== (await lstat(root)).dev) return root;
  return parent;
}

async function baseline(path, selected, previewId, signal) {
  const root = await workspace(path);
  const files = selectedFiles(selected);
  if (previewId !== undefined) {
    const previous = await existingReceipt(root, files, previewId);
    if (previous) return previous;
  }
  await assertPlain(root, signal);
  const staging = await mkdtemp(join(await scratchParent(root, Boolean(previewId)), '.codex-bridge-baseline-'));
  try {
    await git(staging, ['init', '--quiet', '--template=', '--initial-branch=main'], signal);
    const metadata = join(staging, '.git');
    const repository = ['--git-dir', metadata, '--work-tree', root];
    const preview = { workspace_path: root, files, preview_id: await snapshot(root, files, repository, signal) };
    if (previewId === undefined) return preview;
    if (previewId !== preview.preview_id) throw new Error('The baseline preview changed. Review the current files and confirm a new preview.');
    await git(root, [...repository, '-c', 'user.name=Codex Bridge', '-c', 'user.email=codex-bridge@localhost',
      'commit', '--quiet', '--no-gpg-sign', '--allow-empty', '-m', 'Create local development baseline'], signal);
    const result = { ...preview, base_commit: (await git(root, [...repository, 'rev-parse', 'HEAD'], signal)).trim() };
    await writeFile(join(metadata, receiptName), JSON.stringify(result), { flag: 'wx', mode: 0o600 });
    if (await snapshot(root, files, repository, signal) !== previewId) {
      throw new Error('The files changed while applying the baseline. Review a new preview.');
    }
    await assertPlain(root, signal);
    signal?.throwIfAborted();
    const target = join(root, '.git');
    await mkdir(target, { mode: 0o700 }); // Reserve exclusively before replacing our own empty directory.
    const reservation = await lstat(target);
    try { await rename(metadata, target); } catch (error) {
      const current = await info(target);
      if (current?.ino === reservation.ino && current.dev === reservation.dev) await rmdir(target).catch(() => {});
      throw error;
    }
    return result;
  } finally { await rm(staging, { recursive: true, force: true }); }
}

export function previewBaseline(path, files, signal) {
  return baseline(path, files, undefined, signal);
}

export function createBaseline(path, files, previewId, signal) {
  if (typeof previewId !== 'string' || !/^[a-f0-9]{64}$/.test(previewId)) throw new Error('Supply the approved preview_id.');
  return baseline(path, files, previewId, signal);
}
