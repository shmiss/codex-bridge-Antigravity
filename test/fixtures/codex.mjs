#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const cwd = process.cwd();
let input = '';
for await (const part of process.stdin.setEncoding('utf8')) input += part;
const resumed = args.includes('resume');
const threadId = resumed ? args.at(-2) : randomUUID();
const sandbox = args[args.indexOf('--sandbox') + 1];
const snapshot = { args, cwd, input, pid: process.pid };
if (input.includes('FIXTURE_STALL')) {
  process.on('SIGTERM', () => {});
  const leaf = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  snapshot.leafPid = leaf.pid;
  appendFileSync(process.env.FIXTURE_TRACE, `${JSON.stringify(snapshot)}\n`);
  setInterval(() => {}, 1000);
} else {
  appendFileSync(process.env.FIXTURE_TRACE, `${JSON.stringify(snapshot)}\n`);
  if (input.includes('FIXTURE_WRITE') && sandbox === 'workspace-write') writeFileSync('fixture-result.txt', 'worktree edit\n');
  const reply = args.includes('--output-schema') ? JSON.stringify({
    verdict: 'request_changes',
    findings: [{ severity: 'P2', file: 'sample.txt', line: 1, title: 'Test finding', detail: 'Fixture detail', suggestion: 'Fixture fix' }],
  }) : (resumed ? 'continued fixture response' : 'initial fixture response');
  console.log(JSON.stringify({ type: 'thread.started', thread_id: threadId }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: reply } }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
}
