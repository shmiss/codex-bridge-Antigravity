import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexBinary } from '../server/codex-runner.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const pluginName = 'codex-bridge';
const target = join(homedir(), '.gemini', 'config', 'plugins', pluginName);
const files = [
  'assets/logo.svg', 'README.md', 'server/binaries.mjs', 'server/codex-runner.mjs', 'server/index.mjs',
  'server/antigravity-acp.mjs', 'server/antigravity-login.mjs', 'server/dispatch-store.mjs', 'server/dispatch-tools.mjs', 'server/dispatch-worker.mjs',
  'server/review-schema.json', 'server/session-store.mjs', 'server/tools.mjs', 'server/worktree-manager.mjs',
  'server/collab-store.mjs', 'server/collab-tools.mjs', 'server/workspace-tools.mjs',
  'server/workspace-inspect.mjs', 'server/workspace-baseline.mjs',
  'server/collab-workflow.mjs', 'server/collab-delivery.mjs', 'server/collab-evidence.mjs',
  'server/collab-pickup.mjs', 'scripts/pickup.mjs', 'docs/pilot.md', 'docs/acceptance.md', 'scripts/doctor.mjs',
  'skills/codex-collab/SKILL.md', 'skills/codex-collab/references/collab-protocol.md',
  'skills/codex-review/SKILL.md', 'rules/AGENTS.md', 'mcp_config.json', 'plugin.json',
];

function loadIfPresent(path) {
  try {
    if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${path}`);
    return readFileSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function ensureDirectory(path) {
  try { mkdirSync(path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!lstatSync(path).isDirectory()) throw new Error(`Expected a real directory: ${path}`);
}

function install() {
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('Node.js 20+ is required.');
  if (process.argv.length > 2) throw new Error('Usage: ./scripts/install.sh');
  if (!isAbsolute(homedir())) throw new Error('Could not determine the absolute user home path.');
  if (target === source.replace(/\/$/, '')) throw new Error('Run install.sh from the separate source directory.');
  const codex = codexBinary();
  const config = {
    mcpServers: {
      [pluginName]: {
        command: process.execPath,
        args: [join(target, 'server', 'index.mjs'), '--client', 'antigravity'],
        env: { CODEX_BRIDGE_CODEX_BIN: codex },
      },
    },
  };
  const payload = files.map(path => [path, path === 'mcp_config.json'
    ? Buffer.from(`${JSON.stringify(config, null, 2)}\n`) : readFileSync(join(source, path))]);
  mkdirSync(dirname(target), { recursive: true });
  ensureDirectory(target);
  const previous = loadIfPresent(join(target, 'plugin.json'));
  if (previous && JSON.parse(previous).name !== pluginName) throw new Error('Install target belongs to a different plugin.');
  let writes = 0;
  for (const [relative, bytes] of payload) {
    let directory = target;
    for (const part of relative.split('/').slice(0, -1)) {
      directory = join(directory, part);
      ensureDirectory(directory);
    }
    const path = join(target, relative);
    if (loadIfPresent(path)?.equals(bytes)) continue;
    const temporary = join(directory, `.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o644 });
      renameSync(temporary, path);
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
    writes++;
  }
  console.log(`${writes ? `Installed or updated ${writes} files` : 'Already up to date'}: ${target}`);
  console.log(`Node: ${process.execPath}\nCodex: ${codex}`);
}

try { install(); } catch (error) {
  console.error(`Install failed: ${error.message}`);
  process.exitCode = 1;
}
