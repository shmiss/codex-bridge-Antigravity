import { constants, accessSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

const home = homedir();
const bundledCodex = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const commonBins = [
  '/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/usr/bin', '/bin',
  ...['.local/bin', '.npm-global/bin', 'bin', '.volta/bin', '.asdf/shims', '.local/share/mise/shims']
    .map(dir => join(home, dir)),
];

function nvmBins() {
  const root = join(process.env.NVM_DIR || join(home, '.nvm'), 'versions', 'node');
  try {
    return readdirSync(root)
      .filter(name => /^v\d+\.\d+\.\d+$/.test(name))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map(name => join(root, name, 'bin'));
  } catch {
    return [];
  }
}

const pathBins = (process.env.PATH || '').split(delimiter).filter(isAbsolute);
const discoveredBins = [...commonBins, ...nvmBins()];
export const bins = [...new Set([...pathBins, ...discoveredBins])];

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function binary(name, override) {
  if (override) {
    if (!isAbsolute(override) || !executable(override)) {
      throw new Error(`Configured ${name} binary must be an executable absolute path.`);
    }
    return override;
  }
  const candidates = name === 'codex'
    ? [...pathBins.map(dir => join(dir, name)), bundledCodex, ...discoveredBins.map(dir => join(dir, name))]
    : bins.map(dir => join(dir, name));
  return candidates.find(executable) ?? null;
}

export const childEnv = { ...process.env, PATH: bins.join(delimiter) };
