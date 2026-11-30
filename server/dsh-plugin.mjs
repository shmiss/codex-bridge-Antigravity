import { fileURLToPath } from 'node:url';
import * as mcpClient from '@deepseek-ai/dsh-mcp-client';
import { binary } from './binaries.mjs';

export const name = 'dsh-multi-agent-bridge';

export async function apply(ctx) {
  const command = binary('node', process.env.CODEX_BRIDGE_NODE_BIN);
  if (!command) throw new Error('Multi-Agent Bridge requires Node.js 20 or newer on this machine.');
  await ctx.plugin(mcpClient, {
    serverName: 'multi_agent_bridge',
    transport: 'stdio',
    command,
    args: [fileURLToPath(new URL('./index.mjs', import.meta.url)), '--client', 'dsh'],
    env: Object.fromEntries(['CODEX_BRIDGE_COLLAB_DIR', 'CODEX_BRIDGE_CODEX_BIN', 'CODEX_BRIDGE_AGY_BIN']
      .filter(key => process.env[key]).map(key => [key, process.env[key]])),
  });
}
