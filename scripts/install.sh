#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
node_bin="${CODEX_BRIDGE_NODE_BIN:-$(command -v node || true)}"
if [[ -z "$node_bin" ]]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do
    if [[ -x "$candidate" ]]; then
      node_bin="$candidate"
      break
    fi
  done
fi
if [[ "$node_bin" != /* || ! -x "$node_bin" ]]; then
  echo 'Node.js 20+ is required. Set CODEX_BRIDGE_NODE_BIN to its absolute path.' >&2
  exit 1
fi
exec "$node_bin" "$script_dir/install.mjs" "$@"
