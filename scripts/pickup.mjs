import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { scanPickups } from '../server/collab-pickup.mjs';

const [actor, workspace, ...flags] = process.argv.slice(2);
if (!['codex', 'antigravity'].includes(actor) || !workspace || !isAbsolute(workspace) ||
    (flags.length && (flags.length !== 1 || flags[0] !== '--watch'))) {
  console.error('Usage: node scripts/pickup.mjs codex|antigravity /absolute/git/workspace [--watch]');
  process.exitCode = 2;
} else {
  const stop = new AbortController();
  process.once('SIGTERM', () => stop.abort());
  process.once('SIGINT', () => stop.abort());
  try {
    do {
      const processed = await scanPickups(workspace, actor, stop.signal, result => console.log(JSON.stringify(result)));
      if (!flags.length) { console.log(JSON.stringify({ processed })); break; }
      await delay(1000, undefined, { signal: stop.signal });
    } while (!stop.signal.aborted);
  } catch (error) {
    if (!stop.signal.aborted) { console.error(error.message); process.exitCode = 1; }
  }
}
