import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { client, entry } from './helpers.mjs';

test('shared and direct MCP connections advertise and serve the packaged agent guides', async () => {
  const modes = [
    ['--client', 'codex'], ['--client', 'antigravity'], ['--client', 'dsh'], ['--client', 'workbuddy'],
    [], ['--backend', 'antigravity'],
  ];
  for (const mode of modes) {
    const server = client({ args: [entry, ...mode] });
    try {
      const init = await server.rpc('initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'manual-reader', version: '1.0' },
      });
      assert.deepEqual(init.result.capabilities.resources, {});
      const { result: { resources } } = await server.rpc('resources/list', {});
      const start = resources.find(page => page.name === 'Agent quick start');
      assert.ok(start && init.result.instructions.includes(start.uri));
      const contents = new Map();
      for (const page of resources) {
        const path = new URL(page.uri).pathname;
        const text = readFileSync(new URL(`..${path}`, import.meta.url), 'utf8');
        const response = await server.rpc('resources/read', { uri: page.uri });
        assert.deepEqual(response.result.contents, [{ uri: page.uri, mimeType: 'text/markdown', text }]);
        contents.set(page.uri, text);
      }
      // Relative Markdown links must resolve to a page the same MCP client can read.
      for (const [uri, text] of contents) {
        for (const match of text.matchAll(/\[[^\]]+\]\(([^ )]+\.md(?:#[^ )]+)?)\)/g)) {
          const target = new URL(match[1], uri);
          target.hash = '';
          assert.ok(contents.has(target.href), `Missing resource for ${uri} -> ${match[1]}`);
        }
      }
      const unknown = await server.rpc('resources/read', { uri: 'codex-bridge://manual/server/index.mjs' });
      assert.equal(unknown.error.code, -32002);
    } finally {
      await server.close();
    }
  }
});
