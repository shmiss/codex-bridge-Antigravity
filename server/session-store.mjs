import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { sessionPattern } from './codex-runner.mjs';

const stateDir = process.env.CODEX_BRIDGE_STATE_DIR ?? join(homedir(), '.gemini', 'antigravity', 'scratch', '.codex-bridge-state');

function sessionPath(id) {
  if (!sessionPattern.test(id ?? '')) throw new Error('session_id must be a Codex thread UUID.');
  if (!isAbsolute(stateDir)) throw new Error('CODEX_BRIDGE_STATE_DIR must be an absolute path.');
  return join(stateDir, `${id.toLowerCase()}.json`);
}

export async function loadSession(id, workspace) {
  if (!id) return {};
  const file = sessionPath(id);
  const raw = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('Session ID was not issued by this bridge.');
    throw error;
  });
  const state = JSON.parse(raw);
  if (state.workspace !== workspace) throw new Error('Session ID belongs to a different workspace.');
  return state;
}

export async function saveSession(id, state) {
  const file = sessionPath(id);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const temporary = join(stateDir, `${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
  try { await rename(temporary, file); } finally { await unlink(temporary).catch(() => {}); }
}
