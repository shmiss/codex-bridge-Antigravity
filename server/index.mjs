import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { manualResources, readManualPage } from './agent-manual.mjs';
import { callCollab, clients, collabDefinitions } from './collab-tools.mjs';
import { antigravityDefinitions, callDispatch, dispatchDefinitions } from './dispatch-tools.mjs';
import { callTool, definitions } from './tools.mjs';
import { callWorkspaceTool, workspaceTools } from './workspace-tools.mjs';

const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const pending = new Map();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const plugin = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
const args = process.argv.slice(2);
const reverse = args.length === 2 && args[0] === '--backend' && args[1] === 'antigravity';
const actor = args.length === 2 && args[0] === '--client' && clients.includes(args[1]) ? args[1] : null;
if (args.length && !reverse && !actor) throw new Error('Usage: node server/index.mjs [--backend antigravity | --client codex|antigravity|dsh|workbuddy]');
const codexTools = [...definitions, ...dispatchDefinitions];
const clientTools = actor
  ? [...collabDefinitions, ...(actor === 'codex' ? [] : codexTools), ...(actor === 'antigravity' ? [] : antigravityDefinitions)]
  : reverse ? antigravityDefinitions : codexTools;
const tools = [...clientTools, ...workspaceTools];
const toolNames = new Set(tools.map(tool => tool.name));
const dispatched = new Set([...antigravityDefinitions, ...dispatchDefinitions].map(tool => tool.name));
const shared = new Set(collabDefinitions.map(tool => tool.name));
const workspaceNames = new Set(workspaceTools.map(tool => tool.name));
let protocol;
let stopping = false;

function send(message) {
  if (!stopping) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function error(id, code, message) {
  send({ id, error: { code, message } });
}

function result(value, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    ...(!isError && protocol >= '2025-06-18' ? { structuredContent: value } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

async function dispatch(message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return error(null, -32600, 'Invalid request.');
  }
  const { id, method, params } = message;
  if (id === undefined) {
    if (method === 'notifications/cancelled') pending.get(params?.requestId)?.controller.abort();
    return;
  }
  if (!['string', 'number'].includes(typeof id)) return error(null, -32600, 'Invalid request id.');
  if (pending.has(id)) return error(id, -32600, 'Request ID is already active.');
  if (method === 'initialize') {
    if (typeof params?.protocolVersion !== 'string') return error(id, -32602, 'Missing protocolVersion.');
    protocol = versions.has(params.protocolVersion) ? params.protocolVersion : '2025-11-25';
    const name = actor ? 'multi-agent-bridge' : reverse ? 'antigravity-bridge' : plugin.name;
    return send({ id, result: {
      protocolVersion: protocol, capabilities: { tools: {}, resources: {} }, serverInfo: { name, version: plugin.version },
      instructions: (actor
        ? `This connection represents ${actor}. Inspect the workspace before delegation and show the baseline preview before creating a repository. Find assignments with collab_task_list. Acknowledge a pickup with collab_task_update and follow changes with collab_task_wait. Implement in the task checkout and review the exact submitted commit. After the user merges, use collab_task_deliver to record the target branch, clean the worktree and archive. `
        : `This connection runs direct ${reverse ? 'Antigravity' : 'Codex'} sessions. `) +
        `Read the agent manual via resources/list and resources/read. Start at ${manualResources[0].uri} (also installed at skills/codex-collab/SKILL.md).`,
    } });
  }
  if (!protocol) return error(id, -32002, 'Initialize the server first.');
  if (method === 'ping') return send({ id, result: {} });
  if (method === 'tools/list') return send({ id, result: { tools } });
  if (method === 'resources/list') return send({ id, result: { resources: manualResources } });
  if (method === 'resources/templates/list') return send({ id, result: { resourceTemplates: [] } });
  if (method === 'resources/read') {
    if (typeof params?.uri !== 'string') return error(id, -32602, 'A manual resource URI is required.');
    const page = readManualPage(params.uri);
    if (!page) return error(id, -32002, 'Manual resource not found.');
    return send({ id, result: { contents: [page] } });
  }
  if (method !== 'tools/call') return error(id, -32601, 'Method not found.');
  if (typeof params?.name !== 'string') return error(id, -32602, 'Tool name is required.');
  if (!toolNames.has(params.name)) return send({ id, result: result({ message: 'Unknown tool.' }, true) });

  const controller = new AbortController();
  let invoke = callTool;
  if (workspaceNames.has(params.name)) invoke = callWorkspaceTool;
  else if (dispatched.has(params.name)) invoke = callDispatch;
  const input = params.arguments ?? {};
  const task = shared.has(params.name) ? callCollab(params.name, input, actor, controller.signal) : invoke(params.name, input, controller.signal);
  pending.set(id, { controller, task });
  try {
    const value = await task;
    if (!controller.signal.aborted) send({ id, result: result(value) });
  } catch (cause) {
    if (!controller.signal.aborted) send({ id, result: result({ message: cause.message }, true) });
  } finally {
    pending.delete(id);
  }
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  lines.close();
  process.stdin.pause();
  const tasks = [...pending.values()];
  tasks.forEach(({ controller }) => controller.abort());
  await Promise.allSettled(tasks.map(({ task }) => task));
  process.exitCode = 0;
}

lines.on('line', line => {
  if (stopping) return;
  let message;
  try { message = JSON.parse(line); } catch { return error(null, -32700, 'Invalid JSON.'); }
  dispatch(message).catch(() => error(message?.id ?? null, -32603, 'Internal server error.'));
});
lines.once('close', shutdown);
process.stdin.on('error', shutdown);
process.stdout.on('error', shutdown);
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
