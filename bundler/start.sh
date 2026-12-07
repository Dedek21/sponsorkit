#!/usr/bin/env bash
# Start Pimlico Alto bundler against Pharos Atlantic Testnet (chain 688689).
# Executor private key is read from executor-key.json (mode 600) at runtime
# and passed as a CLI arg — it is NEVER written into any config file.
set -euo pipefail
cd "$(dirname "$0")"

KEY_FILE="${KEY_FILE:-./executor-key.json}"
if [ ! -f "$KEY_FILE" ]; then
  echo "ERROR: executor key file not found: $KEY_FILE" >&2
  exit 1
fi

EXECUTOR_KEY=$(node -e "console.log(require('$KEY_FILE').data[0].private_key)")
if [ -z "$EXECUTOR_KEY" ]; then
  echo "ERROR: could not read executor private key" >&2
  exit 1
fi

# Fund the executor first: it needs test PHRS to submit bundles.
# Check balance with: cast balance <executor-address> --rpc-url https://atlantic.dplabs-internal.com
exec ./node_modules/.bin/alto \
  --config ./alto.config.json \
  --entrypoints 0x0000000071727De22E5E9d8BAf0edAc6f37da032 \
  --rpc-url https://atlantic.dplabs-internal.com \
  --port 3000 \
  --executor-private-keys "$EXECUTOR_KEY" \
  --utility-private-key "$EXECUTOR_KEY" \
  "$@"
# Notes:
# - The utility key lets Alto deploy its EntryPointSimulations/PimlicoSimulations
#   contracts on first start (CREATE2 via the deterministic deployer, already
#   deployed on Atlantic). That deploy costs gas, so the executor must be funded
#   first. Same key is used for executor + utility (testnet only).
# - Unfunded smoke test that proves the RPC serves: append
#     --deploy-simulations-contract false
#   (skips the simulation deploy AND the utility-key requirement).
