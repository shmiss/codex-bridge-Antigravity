import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const entry = fileURLToPath(new URL('../server/index.mjs', import.meta.url));
export const minimalEnv = { HOME: homedir(), PATH: '/usr/bin:/bin' };
export const toolNames = [
  'codex_ping', 'codex_discuss', 'codex_delegate_task', 'codex_review_diff', 'codex_manage_worktrees',
  'codex_start', 'codex_send', 'codex_wait', 'codex_cancel',
];
export const reverseToolNames = [
  'antigravity_start', 'antigravity_send', 'antigravity_wait', 'antigravity_cancel', 'antigravity_ping', 'antigravity_reply',
];
export const collabToolNames = ['list', 'get', 'wait', 'create', 'checkout', 'diff', 'update', 'summary', 'deliver'].map(name => `collab_task_${name}`);
export const workspaceToolNames = ['collab_workspace_inspect', 'collab_workspace_baseline'];

export function client({ command = process.execPath, args = [entry], env = minimalEnv, expectedTools = toolNames } = {}) {
  const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  const waiting = new Map();
  let stderr = '';
  let sequence = 0;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  child.on('close', () => {
    for (const waiter of waiting.values()) waiter.reject(new Error(`Server closed before replying. ${stderr}`));
  });
  createInterface({ input: child.stdout }).on('line', line => {
    const response = JSON.parse(line);
    assert.equal(response.jsonrpc, '2.0');
    waiting.get(response.id)?.resolve(response);
    waiting.delete(response.id);
  });
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function rpc(method, params) {
    const id = ++sequence;
    const answer = new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
    send({ id, method, params });
    const timeout = setTimeout(() => waiting.get(id)?.reject(new Error(`Timed out waiting for ${method}. ${stderr}`)), 8_000);
    try { return await answer; } finally { clearTimeout(timeout); waiting.delete(id); }
  }
  async function handshake(start = performance.now()) {
    const initialize = await rpc('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-bridge-test', version: '1.0.0' },
    });
    assert.equal(initialize.result.protocolVersion, '2025-06-18');
    send({ method: 'notifications/initialized' });
    const { result } = await rpc('tools/list', {});
    const ms = performance.now() - start;
    assert.deepEqual(result.tools.map(tool => tool.name), [...expectedTools, ...workspaceToolNames]);
    assert.ok(result.tools.every(tool => tool.inputSchema.type === 'object'));
    assert.ok(result.tools.find(tool => tool.name.endsWith('_start')).inputSchema.required.includes('workspace_path'));
    return ms;
  }
  async function tool(name, args) {
    const response = await rpc('tools/call', { name, arguments: args });
    if (response.error) throw new Error(response.error.message);
    const payload = JSON.parse(response.result.content[0].text);
    if (response.result.isError) throw new Error(payload.message);
    return payload;
  }
  function close() {
    child.stdin.end();
    return closed;
  }
  return { handshake, rpc, tool, close };
}
