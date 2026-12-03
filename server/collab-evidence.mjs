import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { binary } from './binaries.mjs';
import { baselineGitEnv } from './workspace-baseline.mjs';

const execute = promisify(execFile);
export const checkRecipes = ['git-diff-check', 'node-test-macos'];
const gitArgs = ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null'];
const outputLimit = 1024 * 1024;

function evidence(recipe, commit, started, exitCode, output, details) {
  return {
    recipe, commit, started_at: started.toISOString(), finished_at: new Date().toISOString(),
    exit_code: exitCode, passed: exitCode === 0, output_sha256: createHash('sha256').update(output).digest('hex'),
    output_tail: output.toString('utf8').slice(-4000), ...details,
  };
}

async function observed(bin, args, options) {
  try {
    const { stdout, stderr } = await execute(bin, args, options);
    return { code: 0, output: Buffer.concat([stdout, stderr]) };
  } catch (cause) {
    if (!Number.isInteger(cause.code)) throw cause;
    return { code: cause.code, output: Buffer.concat([cause.stdout, cause.stderr]) };
  }
}

// Read committed blobs directly. Git archive may omit export-ignore tests or rewrite
// export-subst blobs; checkout can run local filters. Neither is suitable as a test oracle.
export async function materializeCommit(repository, commit, source, signal) {
  const git = binary('git');
  const options = { cwd: repository, env: baselineGitEnv, signal, encoding: 'buffer',
    timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 };
  const listing = await execute(git, [...gitArgs, 'ls-tree', '-r', '-z', '--full-tree', commit], { ...options, maxBuffer: 4 * 1024 * 1024 });
  const names = new TextDecoder('utf-8', { fatal: true }).decode(listing.stdout).split('\0').filter(Boolean);
  const files = names.map(record => {
    const match = /^(100644|100755|120000) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error('The committed tree contains a submodule or unsupported entry. The local test recipe requires committed source files.');
    const [, mode, oid, path] = match;
    if (path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
      throw new Error('Invalid path in committed tree.');
    }
    return { mode, oid, path: join(source, path) };
  });
  if (!files.length) return;
  const request = execute(git, [...gitArgs, 'cat-file', '--batch'], options);
  request.child.stdin.on('error', () => {});
  request.child.stdin.end(files.map(file => file.oid + '\n').join(''));
  const { stdout } = await request;
  const links = [];
  let cursor = 0;
  for (const file of files) {
    signal?.throwIfAborted();
    const line = stdout.indexOf(10, cursor);
    const [oid, type, bytes] = stdout.toString('ascii', cursor, line).split(' ');
    const end = line + 1 + Number(bytes);
    if (line < 0 || oid !== file.oid || type !== 'blob' || !/^\d+$/.test(bytes) || stdout[end] !== 10) throw new Error('Incomplete Git blob response.');
    const data = stdout.subarray(line + 1, end);
    cursor = end + 1;
    await mkdir(dirname(file.path), { recursive: true, mode: 0o700 });
    if (file.mode === '120000') {
      const target = new TextDecoder('utf-8', { fatal: true }).decode(data);
      const location = relative(source, resolve(dirname(file.path), target));
      if (isAbsolute(target) || location === '..' || location.startsWith('..' + sep)) throw new Error('The local test recipe requires symlink targets inside the committed tree.');
      links.push({ path: file.path, target });
    } else {
      await writeFile(file.path, data, { flag: 'wx', mode: file.mode === '100755' ? 0o755 : 0o644 });
    }
  }
  // Create links last so materialization never follows a link from the submitted tree.
  for (const link of links) await symlink(link.target, link.path);
}

// The OS profile is fixed; paths are bound by -D parameters and never interpreted as policy.
function sandboxArgs(executable, root, writeDir, args) {
  const profile = [
    '(version 1)', '(deny default)', '(import "system.sb")',
    '(deny network*)', '(deny mach-lookup)',
    '(deny file-read* (subpath "/System/Volumes/Data"))',
    '(allow process-exec file-read* file-map-executable (literal (param "EXE")))',
    '(allow file-read-metadata (path-ancestors (param "ROOT")) (path-ancestors (param "EXE")))',
    '(allow file-read* (subpath (param "ROOT")))',
    '(allow file-read* file-write* (subpath (param "WRITE")))',
    '(allow signal (target self))',
  ].join('\n');
  return ['-D', 'EXE=' + executable, '-D', 'ROOT=' + root, '-D', 'WRITE=' + writeDir, '-p', profile, executable, ...args];
}

export async function verifyCheck(repository, current, recipe, signal) {
  const git = binary('git');
  if (!git) throw new Error('Git is required to verify the submitted commit.');
  const commit = current.submission.commit;
  const options = { cwd: repository.root, env: baselineGitEnv, encoding: 'buffer', signal,
    timeout: 30000, killSignal: 'SIGKILL', maxBuffer: outputLimit };
  const started = new Date();
  if (recipe === 'git-diff-check') {
    const { code, output } = await observed(git, [...gitArgs, 'diff', '--no-ext-diff', '--no-textconv',
      '--check', current.base_commit, commit, '--'], options);
    return evidence(recipe, commit, started, code, output, { base_commit: current.base_commit });
  }
  if (recipe !== 'node-test-macos') throw new Error('Unknown check recipe.');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (process.platform !== 'darwin' || major < 22 || (major === 22 && minor < 8)) {
    throw new Error('node-test-macos requires macOS sandbox-exec and Node.js 22.8 or later.');
  }
  const binaryPath = await realpath(process.execPath);
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-check-')));
  const source = join(scratch, 'source');
  const writable = join(scratch, 'tmp');
  try {
    await mkdir(source, { mode: 0o700 });
    await mkdir(writable, { mode: 0o700 });
    await materializeCommit(repository.root, commit, source, signal);
    const isolated = { ...options, cwd: source, env: { HOME: writable, TMPDIR: writable, LC_ALL: 'C',
      PATH: '/usr/bin:/bin', NODE_DISABLE_COLORS: '1' } };
    const args = ['--test', '--experimental-test-isolation=none', '--test-reporter=tap'];
    const { code, output } = await observed('/usr/bin/sandbox-exec',
      sandboxArgs(binaryPath, source, writable, args), isolated);
    const tap = output.toString('utf8');
    const lineNumber = key => Number([...tap.matchAll(new RegExp('^# ' + key + ' (\\d+)$', 'gm'))].at(-1)?.[1] ?? 0);
    const counts = { tests: lineNumber('tests'), pass: lineNumber('pass'), fail: lineNumber('fail') };
    const passed = code === 0 && counts.pass > 0 && counts.fail === 0;
    let execution_status = passed ? 'passed' : 'failed';
    if (/^sandbox-exec: (?:sandbox_apply:|execvp\(\))/m.test(tap) && counts.tests === 0) execution_status = 'runner_unavailable';
    else if (code === 0 && counts.pass === 0) execution_status = 'no_passing_tests';
    return evidence(recipe, commit, started, code, output, { node_version: process.versions.node, argv: args,
      counts, passed, execution_status });
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
