# SponsorKit — Bundler (Pharos Atlantic Testnet)

Self-hosted ERC-4337 bundler for the Pharos **"Build Gasless on Pharos"** developer
challenge (Track 1: custom `willPay` policy contract). Free testnet only — no
mainnet, no real money, never the user's wallets.

- **Chain:** Pharos Atlantic Testnet, chain ID **688689**
- **RPC:** https://atlantic.dplabs-internal.com
- **Explorer:** https://atlantic.pharosscan.xyz
- **EntryPoint v0.7:** `0x0000000071727De22E5E9d8BAf0edAc6f37da032`
- **Official testnet USDC:** `0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B`
- **Core sponsor (built-in, NOT used by our e2e):** `0x000000000000000000000000000000000000cA11`
  — Pharos ships a built-in sponsor; our proof flow uses **our own
  QuotaPaymaster** (Track 1), the core sponsor is only a warmup/fallback path.
- **Deadline target:** submit by **16 Dec 2026** (campaign 7–17 Dec).

## Layout

| File | What it is |
|---|---|
| `start.sh` | Starts Pimlico Alto against Atlantic (port 3000) |
| `alto.config.json` | Alto config (RPC, EntryPoint, chain type; **no secrets**) |
| `executor-key.json` (mode 600) | Fresh executor/utility keypair. **Never print, commit, or paste it.** |
| `alto-first-run.log`, `alto-noutil.log` | Alto startup attempt logs |
| `relayer/relay.mjs` | Fallback handleOps relayer (Node + viem) |
| `relayer/bundler-shim.mjs` | **Working ERC-4337 JSON-RPC bundler shim (port 3000) — used for the live proof** |
| `relayer/sample-userop.json` | Dummy UserOp for dry-run testing |
| `shim-receipts.json` | Persisted UserOp receipts from the shim (userOpHash → receipt) |
| `shim.log` | Shim runtime log |
| `proof-flow.mjs` | Judged proof-flow runner (see below) |

## Executor wallet

- Address: `0xd4c24916360Bc9eC134888C476e9FE50B751F72A`
- Balance (checked 2026-12-08 ~01:46 WIB, at proof time): **0.004265136 PHRS**
  (funded 0.005 + 0.006 PHRS from the deployer, txs `0x1c134d58…` / `0x0ee5d47f…`;
  the rest went to bundle gas + reverted bundles during the proof runs)
- The executor fronts gas for every bundle; the EntryPoint refunds it from the
  paymaster deposit. It also doubles as Alto's **utility account**, which
  deploys Alto's `EntryPointSimulations` / `PimlicoSimulations` contracts on
  first start (CREATE2 via the deterministic deployer, already deployed on
  Atlantic).

### Funding — tight, plan it

- Official faucet: **https://port.pharos.xyz/faucet — max 0.05 PHRS per 12h**,
  requires Connect Wallet (parent browser task).
- That drip is the binding constraint for the whole challenge: one 0.05 PHRS
  claim must cover the simulation-contract deploy (~0.005–0.01 PHRS est.),
  the paymaster funding, activation, and all bundle gas. Keep the executor
  balance minimal and record every spend; do not waste claims on retries.
- Faucet claim for this executor is pending with the parent agent.

## 1. Alto — DOES NOT WORK on Atlantic (do not use as the bundler)

```bash
./start.sh            # port 3000 — FAILS on Atlantic, see below
```

The working bundler paths are the public Cloudflare Worker (see
`bundler/public-endpoint.json`) and the local shim (§3). Alto is kept
in the repo for reference and for chains where its simulation contracts
can deploy; on Atlantic it cannot start (default) or cannot estimate
(`--deploy-simulations-contract false`).
Note: `start.sh` is committed mode 100644 — the snapshot push used for
this repo cannot carry file modes — so invoke it as `bash start.sh` if
you ever run it directly.

### Start result (2026-12-08, unfunded executor) — DEFAULT START FAILS

- ❌ Default `./start.sh` (fresh clone, unfunded throwaway executor) exits 1
  after ~12 s: `Failed to deploy PimlicoSimulations contract —
  TransactionExecutionError: JSON is not a valid request object`
  (eth_sendRawTransaction rejected by the RPC; details errcode 80004,
  errmsg `INVALID_ACCOUNT_ADDRESS`). Measured again in the 5-minute
  reproduction run 1 (2026-12-08). Alto never starts serving.
- ✅ With `--deploy-simulations-contract false` Alto **does boot and serve
  RPC**: `eth_supportedEntryPoints` →
  `["0x0000000071727De22E5E9d8BAf0edAc6f37da032"]`,
  `eth_chainId` → `0xa8231` (688689) — verified in repro run 1. No
  `--chain-type` override needed; `default` works on Atlantic. But
  estimation via simulations will not work in that mode, so it cannot
  estimate or submit UserOps — smoke test only, not a bundler.
- ⚠️ `--min-executor-balance` takes **wei**, not ETH (`0.01` → BigInt error).
  Flag removed; re-add as wei if needed.

### Start result (2026-12-08, funded executor) — FAILED on Atlantic

- ✅ PimlicoSimulations deployed OK (`0xDA8247bb…`, 3,202,827 gas).
- ❌ `EntryPointSimulations` V7 deploy (~5.6M gas, **~41 KB raw tx**) is rejected
  by the Atlantic RPC: `"JSON is not a valid request object"` — apparent
  payload-size limit (the smaller 29 KB Pimlico deploy went through). Alto
  cannot serve as the bundler on Atlantic as-is. Alternate RPCs dead (drpc
  paywalled, cosmostation empty, no Alchemy key on file).
- **The live proof therefore used the handleOps relayer shim (§3), not Alto.**
  If Alto is revived later (e.g. a different RPC or a smaller simulations
  build), re-test estimation + submission before trusting it.

## 3. Bundler shim — the working bundler (used for the live proof)

`relayer/bundler-shim.mjs` serves ERC-4337 JSON-RPC on `http://127.0.0.1:3000`
(`eth_chainId`, `eth_supportedEntryPoints`, `eth_estimateUserOperationGas`,
`eth_sendUserOperation`, `eth_getUserOperationReceipt`/`ByHash`). It submits
`EntryPoint.handleOps` from the executor (gas limit 1,500,000, maxFee 2 gwei,
priority 1 gwei) and decodes exact revert reasons via raw `eth_call` (the RPC
returns revert data in `error.data`; viem's shortMessage hides it). Receipts
persist to `shim-receipts.json`; log to `shim.log`.

```bash
node relayer/bundler-shim.mjs --port 3000   # from bundler/
```

- Restarted 2026-12-08 ~01:46 WIB with two fixes found by the live proof:
  `userOpHash` now uses `abi.encode` (not `encodePacked`) for the inner pack —
  the old form gave wrong hashes, so receipt decoding never matched on-chain
  events and `success` was always reported `true`; and
  `paymasterPostOpGasLimit` in the estimate raised 100,000 → 250,000 (the
  paymaster's `postOp` needs 198,038 gas on first use — see build-log
  2026-12-08 ~01:34–01:51).
- **Live proof (run 7, 2026-12-08 ~01:49–01:51 WIB):** 3 sponsored UserOps
  bundled + executed, 4th rejected with `QuotaExceeded`, Account B 0 PHRS —
  all via this shim. See `proof/SUBMISSION_PROOF.md` and build-log.

## 2. Fallback relayer (`relayer/relay.mjs`)

Minimal `handleOps` submitter if Alto balks on this chain. The relayer EOA
calls `EntryPoint.handleOps([userOp], beneficiary)` and pays gas up front;
the EntryPoint refunds it from the paymaster deposit.

```bash
node relayer/relay.mjs --userop <signed-userop.json> --dry-run   # build calldata, no RPC, no funds
node relayer/relay.mjs --userop <signed-userop.json> --simulate  # eth_call it first
node relayer/relay.mjs --userop <signed-userop.json> --send      # submit (needs funded relayer)
node relayer/relay.mjs --serve --port 3001                      # POST /relay, GET /health
```

Accepts packed **or** unpacked v0.7 UserOp JSON, validates fields + signature
presence, computes the v0.7 `userOpHash` for logging.

Tested 2026-12-08:
- `--dry-run` ✅ builds 676-byte `handleOps` calldata, exit 0.
- `--simulate` ✅ reaches the chain, reverts `AA93 invalid paymasterAndData`
  (expected — dummy paymaster in the sample file).
- `--serve` ✅ `GET /health` returns chain/entryPoint/relayer/balance.
- `--send` not tested — executor has 0 PHRS (refuses cleanly).

## 3. Proof flow (`proof-flow.mjs`) — the judged e2e

Implements the challenge proof (rules §"What to submit" / SUBMISSION_PROOF.md):

| Step | What happens | Recorded |
|---|---|---|
| (a) Activation | Account A funds paymaster + calls `activate(Account B)` — **run by the contracts agent**, tx hash passed in with `--activation-tx` | activation tx hash |
| (b) Control | Same UserOp **without** paymaster, simulated via `eth_call` — Account B holds 0 PHRS so it must fail | revert reason |
| (c) Sponsored ×3 | 3 sponsored UserOps submitted via Alto (fallback: relayer) | tx hash + explorer link each |
| (d) Quota | 4th sponsored attempt in the same 24h window — paymaster must reject (`QuotaExceeded`) | rejection / revert |
| (e) Balances | Account B PHRS before/after (must stay **0**), paymaster EntryPoint deposit before/after | balances |

```bash
node proof-flow.mjs --deployments ../contracts/deployments-atlantic.json \
  --userops ./signed-userops.json --activation-tx 0x... [--dry-run]
# writes ../proof/bundler-proof.json for the proof packager
```

Inputs: deployments file (paymaster + accountB addresses) and `signed-userops.json`
(array of ≥ 4 signed v0.7 UserOps from Account B, nonce order). This script never
builds/signs UserOps and never touches Account A's key.

**Status: READY, BLOCKED on contracts + funding.** Tested in blocked states:
- No deployments file → clean `BLOCKED: contracts not deployed yet`, exit 0,
  proof JSON written with `blocked` set.
- Fake deployments + sample ops `--dry-run` → balance reads + control
  simulation run, genuine on-chain revert recorded, no UserOp submitted.
- Real run needs: contracts deployed + paymaster funded + executor funded +
  4 signed UserOps. The 4th-op rejection is the quota boundary proof (≥ 2
  boundaries required for the submission form; the second is "Account B stays 0").

## Security

- Executor key lives only in `executor-key.json` (mode 600). It is passed to
  Alto as a CLI arg at runtime and never written into config, logs, or the repo.
- Incident 2026-12-08: the first executor key appeared in a runtime
  process-list log during the Alto start test. Contained (log deleted) and the
  key was **rotated** — the address above is the replacement; the old key was
  never funded or shared and is discarded.
- No mainnet, no user wallets, no secrets in git. `node_modules/` and
  `executor-key.json` must stay out of any commit.
