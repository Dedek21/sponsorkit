# Source verification — QuotaPaymaster (Atlantic Testnet)

**Status: NOT verified yet.** Verification from the VM is blocked (see below).
Do this once from a normal browser / non-VM machine.

## Contract
- Address: `0x42fde424cc5e28a1d8eaf50a1a5448205673509e`
- Explorer: https://atlantic.pharosscan.xyz/address/0x42fde424cc5e28a1d8eaf50a1a5448205673509e
- Source: `src/QuotaPaymaster.sol:QuotaPaymaster` (flattened copy in this dir:
  `QuotaPaymaster.flattened.sol`, 466 lines, SPDX MIT)

## Compiler settings (must match exactly)
- Solidity `0.8.24+commit.e11b9ed9`
- Optimizer: enabled, 200 runs
- EVM version: cancun
- License: MIT (3)

## Constructor arguments (ABI-encoded, no 0x prefix)
```
0000000000000000000000000000000071727de22e5e9d8baf0edac6f37da032
000000000000000000000000b9ba1dc469024003c41518c3fcf8401dc3cdf499
0000000000000000000000000000000000000000000000000011c37937e08000
0000000000000000000000000000000000000000000000000000000000000003
00000000000000000000000000000000000000000000000000470de4df820000
```
As one string:
`0000000000000000000000000000000071727de22e5e9d8baf0edac6f37da032000000000000000000000000b9ba1dc469024003c41518c3fcf8401dc3cdf4990000000000000000000000000000000000000000000000000011c37937e08000000000000000000000000000000000000000000000000000000000000000000300000000000000000000000000000000000000000000000000470de4df820000`
- Decoded: entryPoint `0x0000000071727De22E5E9d8BAf0edAc6f37da032`,
  owner `0xB9BA1dc469024003c41518C3FcF8401dc3cDF499`,
  policy `(dailyGasCap 5000000000000000, dailyTxCap 3, globalDailyBudget 20000000000000000)`

## Option A — forge (from a normal machine, not this VM)
```sh
cd contracts
forge verify-contract --chain-id 688689 --verifier blockscout \
  --verifier-url "https://api.socialscan.io/pharos-atlantic-testnet/v1/explorer/command_api/contract" \
  --compiler-version 0.8.24 --optimizer-runs 200 --evm-version cancun \
  --constructor-args <hex above> \
  0x42fde424cc5e28a1d8eaf50a1a5448205673509e src/QuotaPaymaster.sol:QuotaPaymaster
```

## Option B — explorer web form (browser)
Open the contract address on atlantic.pharosscan.xyz → Verify & Publish →
Solidity (single file) → paste `QuotaPaymaster.flattened.sol` → compiler
0.8.24, optimizer on / 200 runs, EVM cancun → paste constructor args above.

## Why not done from the VM (2026-12-08 01:2x WIB)
- `https://atlantic.pharosscan.xyz/api` 404s (the explorer is a custom
  SvelteKit app, not a Blockscout instance at /api).
- The real backend is SocialScan:
  `https://api.socialscan.io/pharos-atlantic-testnet/v1/explorer/command_api/contract`
  (per AgentFOS docs). GETs to it return HTTP 200.
- Every POST to it from this VM returns **403 Forbidden** — forge
  (3 attempts) and a direct curl/python POST with a browser User-Agent
  alike. Consistent with WAF/IP filtering of the VM's shared egress, not
  with wrong parameters. Retry from a normal browser/machine.

## Update 2026-12-08 ~02:30 WIB (public-endpoint fixer)
- The 403 is GONE: a JSON POST now reaches the API and returns **422**
  (missing `module`/`action` fields — the API parses requests fine).
- A full `verifysourcecode` POST (module=contract, flattened source,
  compiler 0.8.24+commit.e11b9ed9, optimizer 200, cancun, ctor args above)
  now fails backend-side: **HTTP 503 "no healthy upstream"** on GET
  `getsourcecode`, and the POST connection is dropped
  (`RemoteDisconnected`) — retried 3x, same result. The SocialScan
  backend is unhealthy right now, not blocking us.
- Script used: `/tmp/verify-attempt.py` (reads the flattened source,
  posts JSON). Re-run it when the backend recovers, or use Option A/B
  from a normal browser/machine. Verification is STILL NOT DONE.

## Update 2026-12-08 ~12:52 WIB (retry)
- Recreated the script durably at
  `contracts/verification/verify-attempt.py` (the /tmp copy was cleaned).
- GET `getsourcecode` now returns **HTTP 200** but body
  `{"message":"the action is error","status":"0"}` — no SourceCode
  returned, so status is still NOT verified (different from the 503 at
  02:30; the action itself is rejected or the backend is degraded).
- Full `verifysourcecode` POST (same payload as 02:30): **HTTP 403
  Forbidden** on all 3 attempts (30s apart), body
  `<!doctype html>...<title>403</title>403 Forbidden`. The 403 that was
  gone at 02:30 is BACK — WAF/IP filtering of the VM's shared egress
  again, not a parameter problem.
- Forge Option A (`forge verify-contract`, blockscout verifier): also
  **403 Forbidden** on all 6 internal retries, same HTML body.
- Status: **STILL NOT VERIFIED.** Blocker is the VM egress 403 (plus an
  inconclusive getsourcecode response). Unblocks: retry later from this
  VM in case the WAF rule lifts again (it did briefly at ~02:30), or do
  Option A/B from a normal browser/machine.
