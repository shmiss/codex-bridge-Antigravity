#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.5.5'); process.exit(0); }
const profile = args[args.indexOf('--gemini-dir') + 1];
if (!args.includes('--sandbox') || !args.includes('--include-default-customizations=false')) process.exit(2);
let sessionId;
let cwd;
let mode = 'auto';
let current;
const agentModes = () => ({ currentModeId: mode, availableModes: ['auto', 'default', 'plan'].map(id => ({ id, name: id })) });
const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const result = (id, payload) => send({ id, result: payload });
const trace = value => appendFileSync(process.env.FIXTURE_ACP_TRACE, `${JSON.stringify(value)}\n`);
const notify = update => send({ method: 'session/update', params: { sessionId, update } });

function complete(text) {
  if (!current) return;
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  result(current.id, { stopReason: 'end_turn' });
  current = null;
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const { id, method, params, result: response } = JSON.parse(line);
  if (id === 'permission-1' && response) {
    const option = response.outcome.optionId;
    trace({ method: 'permission_result', mode, option });
    if (!current) return;
    if (option === 'allow-once' && mode === 'default') {
      writeFileSync(join(cwd, 'approved.txt'), 'approved\n');
      complete('permission granted once');
    } else complete('permission denied');
    return;
  }
  trace({ method, cwd: params?.cwd, mode, sessionId: params?.sessionId, clientInfo: params?.clientInfo });
  if (method === 'initialize') return result(id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  if (method === 'session/new') {
    if (process.env.FIXTURE_ACP_AUTH_REQUIRED) {
      return send({ id, error: { code: -32000, message: 'Authentication required' } });
    }
    sessionId = randomUUID();
    cwd = params.cwd;
    writeFileSync(join(profile, `${sessionId}.json`), JSON.stringify({ cwd, marker: '' }));
    return result(id, { sessionId, modes: agentModes() });
  }
  if (method === 'session/resume') {
    sessionId = params.sessionId;
    const record = JSON.parse(readFileSync(join(profile, `${sessionId}.json`), 'utf8'));
    if (record.cwd !== params.cwd) return send({ id, error: { code: -32602, message: 'cwd changed' } });
    cwd = record.cwd;
    return result(id, { modes: agentModes() });
  }
  if (method === 'session/set_mode') { mode = params.modeId; return result(id, {}); }
  if (method === 'session/cancel') {
    if (current) result(current.id, { stopReason: 'cancelled' });
    current = null;
    return;
  }
  if (method === 'session/prompt') {
    current = { id };
    const text = params.prompt[0].text;
    const marker = /MARKER:([A-Z0-9_]+)/.exec(text)?.[1];
    if (marker) {
      writeFileSync(join(profile, `${sessionId}.json`), JSON.stringify({ cwd, marker }));
      return complete(marker);
    }
    if (text.includes('RECALL')) {
      const record = JSON.parse(readFileSync(join(profile, `${sessionId}.json`), 'utf8'));
      return complete(record.marker);
    }
    if (text.includes('PERMISSION')) {
      return send({ id: 'permission-1', method: 'session/request_permission', params: {
        sessionId,
        toolCall: { title: 'Write approved.txt', kind: 'edit', locations: [{ path: join(cwd, 'approved.txt') }] },
        options: [
          { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'allow-always', kind: 'allow_always', name: 'Always allow' },
          { optionId: 'reject-once', kind: 'reject_once', name: 'Reject once' },
        ],
      } });
    }
    return complete('done');
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: 'Unknown fixture method' } });
});
