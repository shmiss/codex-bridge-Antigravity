import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { client, collabToolNames, minimalEnv, reverseToolNames, toolNames, workspaceToolNames } from './helpers.mjs';

const root = join(homedir(), '.gemini', 'config', 'plugins', 'codex-bridge');
const config = JSON.parse(readFileSync(join(root, 'mcp_config.json'), 'utf8'));
assert.deepEqual(Object.keys(config), ['mcpServers']);
assert.deepEqual(Object.keys(config.mcpServers), ['codex-bridge']);
const { command, args, env } = config.mcpServers['codex-bridge'];
assert.deepEqual(Object.keys(config.mcpServers['codex-bridge']).sort(), ['args', 'command', 'env']);
assert.ok(isAbsolute(command) && isAbsolute(env.CODEX_BRIDGE_CODEX_BIN));
assert.deepEqual(args, [join(root, 'server', 'index.mjs'), '--client', 'antigravity']);
const started = performance.now();
const reverse = process.argv.includes('--reverse');
const expectedTools = reverse ? reverseToolNames : [...collabToolNames, ...toolNames];
const server = client({
  command, args: reverse ? [args[0], '--backend', 'antigravity'] : args,
  env: { ...minimalEnv, ...env }, expectedTools,
});
try {
  const ms = await server.handshake(started);
  assert.ok(ms < 500, `Installed handshake took ${ms.toFixed(1)} ms`);
  const info = await server.tool(reverse ? 'antigravity_ping' : 'codex_ping', {});
  if (reverse) {
    assert.ok(isAbsolute(info.agy_bin));
    assert.ok(info.version);
  } else {
    assert.ok(info.ok, JSON.stringify(info));
    assert.equal(info.codex_bin, env.CODEX_BRIDGE_CODEX_BIN);
  }
  console.log(JSON.stringify({ path: root, tools: expectedTools.length + workspaceToolNames.length, handshake_ms: Number(ms.toFixed(1)), ...info }, null, 2));
} finally {
  assert.deepEqual(await server.close(), [0, null]);
}
