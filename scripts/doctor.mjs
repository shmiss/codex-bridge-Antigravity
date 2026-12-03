#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const usage = 'node scripts/doctor.mjs <antigravity|codex|dsh|workbuddy> [--workspace PATH --task ID] [--host-error-stdin]';
const clients = ['antigravity', 'codex', 'dsh', 'workbuddy'];

function hostDiagnosis(text) {
  if (/authentication required|not logged in|not signed in|missing.credential|no api key|unauthorized|\b401\b/i.test(text)) {
    return { code: 'login_required', next: 'Sign in to the same host profile that is launching this task.' };
  }
  if (/approval.{0,60}(denied|rejected|required)|permission.{0,60}(denied|rejected|required)|tool.{0,60}(denied|rejected)|user.{0,24}(declined|rejected)/i.test(text)) {
    return { code: 'permission_reported', next: 'Check the named tool or file operation in the host permission prompt and its decision history.' };
  }
  return { code: 'unclassified', next: 'Inspect the original host message and the task status.' };
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    workspace: { type: 'string' }, task: { type: 'string' }, 'host-error-stdin': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(usage); return; }
  const [actor] = positionals;
  if (positionals.length !== 1 || !clients.includes(actor) || (values.task && !values.workspace)) throw new Error(usage);
  const entry = fileURLToPath(new URL('../server/index.mjs', import.meta.url));
  const proc = spawn(process.execPath, [entry, '--client', actor], { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(proc, 'close');
  proc.stdin.on('error', () => {});
  const replies = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function request(method, params) {
    const requestId = ++id;
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, 25000);
    try {
      for (;;) {
        const line = await replies.next();
        if (line.done) throw new Error(timedOut ? 'Bridge diagnostic timed out.' : 'Bridge closed before replying.');
        const message = JSON.parse(line.value);
        if (message.id !== requestId) continue;
        if (message.error) throw new Error(message.error.message);
        if (message.result.isError) throw new Error(JSON.parse(message.result.content[0].text).message);
        return message.result;
      }
    } finally { clearTimeout(timer); }
  }
  async function call(name, args) {
    const result = await request('tools/call', { name, arguments: args });
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  }
  const report = { client_identity: actor, probe: 'standalone_bridge_process' };
  try {
    const init = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bridge-doctor', version: '1' } });
    proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const { tools } = await request('tools/list', {});
    report.bridge = { ...init.serverInfo, protocol: init.protocolVersion, tool_count: tools.length };
    if (tools.some(t => t.name === 'codex_ping')) {
      const info = await call('codex_ping', {});
      report.codex_worker = { found: info.ok, version: info.version ?? null, login_ready: info.auth_ready ?? null, message: info.message };
    }
    if (values.workspace) {
      const workspace_path = await realpath(values.workspace);
      const view = await call('collab_workspace_inspect', { workspace_path });
      report.workspace = { state: view.state, repository_root: view.repository_root, base_commit: view.base_commit };
      if (values.task) {
        const task = await call('collab_task_get', { workspace_path, task_id: values.task });
        report.task = { id: task.task_id, revision: task.revision, status: task.status, attention: task.attention };
      }
    }
  } finally { proc.stdin.end(); await closed; }
  if (values['host-error-stdin']) {
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 65536) throw new Error('Supply at most 64 KiB of host diagnostic text.');
    }
    report.host_message = hostDiagnosis(input);
  }
  console.log(JSON.stringify(report, null, 2));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
