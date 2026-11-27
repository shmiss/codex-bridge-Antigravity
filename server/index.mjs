import { createInterface } from 'node:readline';
import { callTool, definitions } from './tools.mjs';

const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const pending = new Map();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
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
    return send({ id, result: { protocolVersion: protocol, capabilities: { tools: {} }, serverInfo: { name: 'codex-bridge', version: '0.1.0' } } });
  }
  if (!protocol) return error(id, -32002, 'Initialize the server first.');
  if (method === 'ping') return send({ id, result: {} });
  if (method === 'tools/list') return send({ id, result: { tools: definitions } });
  if (method !== 'tools/call') return error(id, -32601, 'Method not found.');
  if (typeof params?.name !== 'string') return error(id, -32602, 'Tool name is required.');

  const controller = new AbortController();
  const task = callTool(params.name, params.arguments ?? {}, controller.signal);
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
