import { readFileSync } from 'node:fs';

const pages = [
  ['skills/codex-collab/SKILL.md', 'Agent quick start'],
  ['skills/codex-collab/references/collab-protocol.md', 'Shared tasks by role'],
  ['skills/codex-collab/references/provider-tools.md', 'Direct Codex and Antigravity sessions'],
  ['skills/codex-collab/references/computer-use.md', 'Computer Use by the receiving agent'],
  ['skills/codex-review/SKILL.md', 'Independent code review'],
  ['docs/pilot.md', 'Client setup and troubleshooting'],
  ['docs/acceptance.md', 'Host verification results'],
];

export const manualPaths = pages.map(([path]) => path);
export const manualResources = pages.map(([path, name]) => ({
  uri: `codex-bridge://manual/${path}`, name, mimeType: 'text/markdown',
}));

export function readManualPage(uri) {
  const index = manualResources.findIndex(page => page.uri === uri);
  if (index < 0) return null;
  const url = new URL(`../${manualPaths[index]}`, import.meta.url);
  return { uri, mimeType: 'text/markdown', text: readFileSync(url, 'utf8') };
}
