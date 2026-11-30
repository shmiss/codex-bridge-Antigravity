import { fileURLToPath } from 'node:url';

const [client, ...extra] = process.argv.slice(2);
if (extra.length || !['codex', 'antigravity', 'workbuddy', 'dsh'].includes(client)) {
  console.error('Usage: node scripts/client-config.mjs codex|antigravity|workbuddy|dsh');
  process.exit(1);
}

const name = 'multi_agent_bridge';
const command = process.execPath;
const args = [fileURLToPath(new URL('../server/index.mjs', import.meta.url)), '--client', client];
const env = Object.fromEntries(['CODEX_BRIDGE_COLLAB_DIR', 'CODEX_BRIDGE_CODEX_BIN', 'CODEX_BRIDGE_AGY_BIN']
  .filter(key => process.env[key]).map(key => [key, process.env[key]]));
const config = { command, args, ...(Object.keys(env).length ? { env } : {}) };

if (client === 'codex') {
  console.log(`[mcp_servers.${name}]`);
  console.log(`command = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\ntool_timeout_sec = 120`);
  if (config.env) console.log(`env = { ${Object.entries(env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ')} }`);
} else if (client === 'dsh') {
  // A JSON flow mapping is valid YAML and safely preserves paths with spaces and colons.
  console.log(`- insert:\n    - id: mcp-multi-agent-bridge\n      name: '@deepseek-ai/dsh-mcp-client'\n      config: ${JSON.stringify({ serverName: name, transport: 'stdio', ...config })}`);
} else {
  const entry = client === 'workbuddy' ? { type: 'stdio', ...config } : config;
  console.log(JSON.stringify({ mcpServers: { [name]: entry } }, null, 2));
}
