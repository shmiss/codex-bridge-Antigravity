import { spawn } from 'node:child_process';
import { antigravityBinary, prepareProfile } from './antigravity-acp.mjs';
import { childEnv } from './binaries.mjs';

try {
  const cli = spawn(antigravityBinary(), ['acp', '--gemini-dir', prepareProfile(), '--login'], {
    env: childEnv, stdio: 'inherit',
  });
  cli.once('error', error => { console.error(error.message); process.exitCode = 1; });
  cli.once('exit', code => { process.exitCode = code ?? 1; });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
