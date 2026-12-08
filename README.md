# SponsorKit — Gasless Sponsorship on Pharos Atlantic

**Track 1 — Custom willPay Policy Contract** · Pharos "Build Gasless on Pharos"
developer challenge (7–17 Dec 2026) · **Target: 1st place**

SponsorKit is a reusable ERC-4337 sponsorship stack on Pharos Atlantic
Testnet (chain ID 688689). Its core is the **QuotaPaymaster**, a standalone
sponsor policy contract that implements the **willPay decision** — in
EIP-4337 v0.7 Paymaster style as `validatePaymasterUserOp` — and answers,
per UserOp, whether the sponsor will pay the gas: yes only for a user the
sponsor activated, calling an allowlisted target, inside the user's daily
quota and the sponsor's daily budget. Anything else reverts with a named
error, so the denial is visible on-chain.

One paid activation by the sponsor (Account A) unlocks sponsored UserOps for
a user (Account B) who holds **0 PHRS** — activate once, run gasless
afterwards, no gas prompt after activation.

> **Status (2026-12-08):** contracts are **deployed and funded on Atlantic**
> (see [Deployed addresses](#deployed-addresses)). The end-to-end proof run
> is **complete and verified 5/5** — 3 sponsored txs, the 4th attempt
> rejected with `QuotaExceeded`, Account B at 0 PHRS throughout (see
> [Submission proof](#submission-proof)). The SDK reads live on-chain state
> and its live tests pass against the real paymaster.
> Still pending: source verification on the explorer (the verify API
> 403s POSTs from our VM — retried 2026-12-08 ~12:52 WIB, 403 back;
> retry from a normal machine, see `contracts/verification/VERIFY.md`)
> and the timed 5-minute reproduction run (done 2026-12-08 — run 2 passed
> all steps in 1m 07s, see [5-minute reproduction](#5-minute-reproduction)).
> The demo video is done — link below.
> Nothing here claims a hash or URL that does not exist yet.
>
> **Live demo:** https://spiffy-marshmallow-932434.netlify.app — public
> frontend (Netlify, no login required), built from this repo and pointed
> at the live public bundler.

## Contents

- [How it works](#how-it-works)
- [The willPay policy (boundaries)](#the-willpay-policy-boundaries)
- [Deployed addresses](#deployed-addresses)
- [5-minute reproduction](#5-minute-reproduction)
- [Repository layout](#repository-layout)
- [Configuration](#configuration)
- [Judge verification steps](#judge-verification-steps)
- [Judging-criteria mapping](#judging-criteria-mapping)
- [Demo video](#demo-video)
- [Submission proof](#submission-proof)
- [Keys — read this before touching anything](#keys--read-this-before-touching-anything)
- [Links](#links)
- [License](#license)

## How it works

```
Account B (0 PHRS)            Alto bundler              EntryPoint v0.7
  Smart account  ──UserOp──▶  (self-hosted, :3000) ──▶ 0x0000000071727De22E5E9d8BAf0edAc6f37da032
  (SimpleAccount)              eth_sendUserOperation          │
                                                              ▼
                                                  QuotaPaymaster (willPay)
                                                  validatePaymasterUserOp()
                                                  ├─ activated(user)? ──► revert NotActivated
                                                  ├─ target allowlisted? ► revert TargetNotAllowed
                                                  ├─ txs today < 3? ────► revert QuotaExceeded
                                                  ├─ gas today < cap? ──► revert DailyGasCapExceeded
                                                  ├─ global budget left? ► revert GlobalBudgetExceeded
                                                  └─ else: SPONSOR PAYS ──► postOp() accounts actual cost
                                                              │
                                                              ▼
                                              DemoTarget.increment() / testnet USDC transfer
```

1. **Account A (sponsor)** deploys the paymaster, funds its EntryPoint
   deposit (0.02 PHRS), sets the policy, and calls `activate(Account B)`.
   One transaction each; activation is separate from funding.
2. **Account B** owns a `SimpleAccount` smart account (counterfactual,
   deployed via `SimpleAccountFactory`) and holds **0 PHRS** by
   construction. It signs UserOps; it never pays gas.
3. **Alto** (self-hosted Pimlico bundler, `bundler/`) submits the UserOps.
   A `handleOps` relayer fallback (`bundler/relayer/relay.mjs`) exists if
   Alto is down.
4. The **QuotaPaymaster** decides per UserOp and accounts the *actual* gas
   cost in `postOp` — including on reverted UserOps, so a revert still
   burns quota (no free griefing).
5. The **frontend** (`frontend/`) is a dashboard: activation status, quota
   counter ("3 sponsored tx per 24h"), gas spent, global budget left, and a
   Proof panel with live explorer links.
6. The **SDK** (`sdk/`, package `sponsorkit`) is the reusable off-chain
   half: quota reads, a `preflight()` that simulates the willPay decision
   without sending a transaction, and sponsored-UserOp assembly — so any
   builder on Atlantic can reuse the policy without re-implementing the
   plumbing.

## The willPay policy (boundaries)

Live on-chain policy (readable via `policy()` on the paymaster):

| Boundary | Value | Enforcement | Denial signal |
|---|---|---|---|
| **Per-user tx quota** | **3 sponsored tx / user / 24h** | `txsUsedToday(user)` counts in `postOp`; 4th UserOp reverts | `QuotaExceeded` |
| **Per-user daily gas cap** | **0.005 PHRS / user / 24h** | `spentToday(user)` vs cap, checked pre- and post-op | `DailyGasCapExceeded` |
| **Global daily sponsor budget** | **0.02 PHRS / 24h, all users** | `spentGlobalToday()` vs budget | `GlobalBudgetExceeded` |
| **Activation gate** | sponsor must `activate(user)` first | `activated` mapping; never-activated users revert | `NotActivated` |
| **Target allowlist** | DemoTarget + official testnet USDC only | selector + target checked in validation | `TargetNotAllowed` / `UnknownCallSelector` |

Daily windows are keyed by `block.timestamp / 1 days` (UTC day) and reset
lazily. The two headline boundaries for the submission are the **per-user
tx quota (3-ok / 4th-reverts)** and the **global daily budget** (live
remaining-budget reads; a dedicated exhaustion run is a follow-up — see
`proof/SUBMISSION_PROOF.md` §7). Account B stays at **0 PHRS** before and
after every sponsored tx — the sponsor pays, verifiably.

## Deployed addresses

Pharos Atlantic Testnet — chain ID **688689** · RPC
`https://atlantic.dplabs-internal.com` · Explorer
`https://atlantic.pharosscan.xyz`

| Contract | Address | Deploy tx |
|---|---|---|
| QuotaPaymaster (willPay policy) | [`0x42fde424cc5e28a1d8eaf50a1a5448205673509e`](https://atlantic.pharosscan.xyz/address/0x42fde424cc5e28a1d8eaf50a1a5448205673509e) | [`0xa88f5ae3653335371b66fd899eabcfbb6aa523566e8f9beaf6931f5298c35f76`](https://atlantic.pharosscan.xyz/tx/0xa88f5ae3653335371b66fd899eabcfbb6aa523566e8f9beaf6931f5298c35f76) |
| SimpleAccountFactory | [`0x4bee5c43aea747eb504250cb4ad28ba6543b9c20`](https://atlantic.pharosscan.xyz/address/0x4bee5c43aea747eb504250cb4ad28ba6543b9c20) | [`0xf43c6386648806957d191d03424acdeea4e14a56a7eff0d0761a4053913cec3d`](https://atlantic.pharosscan.xyz/tx/0xf43c6386648806957d191d03424acdeea4e14a56a7eff0d0761a4053913cec3d) |
| DemoTarget | [`0x4b038ad9860ad4fd6365f98ffc3d15a3b3affee7`](https://atlantic.pharosscan.xyz/address/0x4b038ad9860ad4fd6365f98ffc3d15a3b3affee7) | [`0xe31de8df71c106a022d2953ab74814f5f4e198d0dfef1a7a58ed4b4c2c6cec53`](https://atlantic.pharosscan.xyz/tx/0xe31de8df71c106a022d2953ab74814f5f4e198d0dfef1a7a58ed4b4c2c6cec53) |
| EntryPoint v0.7 | [`0x0000000071727De22E5E9d8BAf0edAc6f37da032`](https://atlantic.pharosscan.xyz/address/0x0000000071727De22E5E9d8BAf0edAc6f37da032) | — (canonical) |
| Official testnet USDC | [`0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B`](https://atlantic.pharosscan.xyz/address/0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B) | — |
| Core sponsor (built-in, not used) | `0x000000000000000000000000000000000000cA11` | — |

Setup transactions (all status 1, 2026-12-08): allowlist
[`0x9b001ddfb7cde6bf96d979333b6a87a752bddbbfe751d2d86bc434ceb8928ed9`](https://atlantic.pharosscan.xyz/tx/0x9b001ddfb7cde6bf96d979333b6a87a752bddbbfe751d2d86bc434ceb8928ed9),
deposit
[`0x17591198ff44e476ba3fc4ed81e50970ac5a590bad2b6d0128189f306a3fcf57`](https://atlantic.pharosscan.xyz/tx/0x17591198ff44e476ba3fc4ed81e50970ac5a590bad2b6d0128189f306a3fcf57),
activate Account B
[`0x4b745403562c6bb866fe9238b0771bc99ab2f4abe938eadb52e4d3583b34b0da`](https://atlantic.pharosscan.xyz/tx/0x4b745403562c6bb866fe9238b0771bc99ab2f4abe938eadb52e4d3583b34b0da).
The paymaster was redeployed 2026-12-08 after a `ValidationDataLib` fix
(it supersedes `0xc05e663579f513f7c2ce1e2aa3c9f2b353f55433`, whose deposit
was withdrawn — now 0). Live deposit at proof time: 0.049230351 PHRS.

- Sponsor / Account A (deployer): `0xB9BA1dc469024003c41518C3FcF8401dc3cDF499`
- Assigned Account B (sponsored user): EOA `0xe45A6C470E5f9599e51EB9B515E78eCd94980477`, smart account `0x5aDfA1689723E9846Ecd76EAdD09c5Ea0f12B753`
- Full machine-readable record: `contracts/deployments-atlantic.json`
- Source verification on the explorer: **TBD** — the verify API rejects
  POSTs from our VM (403 again as of 2026-12-08 ~12:52 WIB; it briefly
  cleared at ~02:30; GET `getsourcecode` returns an action error — see
  `contracts/verification/VERIFY.md` for the exact retry command,
  constructor args, and flattened source). Until it lands, read contract
  state with `cast call` (see [Judge verification steps](#judge-verification-steps)).

## 5-minute reproduction

Target: **≤ 5 minutes for steps 1–3 + 6–8** (clone → build → test →
configure → bundler check → proof plan → verify). Steps 4–5 (deploy,
fund + activate) are excluded — they depend on the faucet and chain.
This path is written to run from this README alone, with fresh throwaway
accounts. The timed steps need **no funded wallet and no private key**:
the dry-run is read-only and the verifier only reads live state.

**Prerequisites:** Node 18+ (`node --version`), Foundry (`forge`, `cast`
— install with `curl -L https://foundry.paradigm.xyz | bash && foundryup`,
then make sure `forge` and `cast` are on your `PATH`), `git`, `curl`.

> **Honest status: the timed run was executed 2026-12-08 — see the
> timings table in `proof/repo-checklist.md` §3.** The first attempt
> (run 1, same day) failed three steps exactly as written and each was
> fixed before run 2 was repeated from scratch:
> (1) step 3 told the reader to set a `PRIVATE_KEY` in `.env`, but
> `.env.example` has no such field, says never to put a key in `.env`,
> and no script in the repo loads `.env` at all;
> (2) `bundler/start.sh` was committed without the executable bit, so
> `./start.sh` failed with "Permission denied" from a fresh clone;
> (3) `run-proof.mjs --dry-run` refused to run without both private key
> files — even though a dry-run sends nothing. The script now loads keys
> only for a live run (see the note in `proof/run-proof.mjs`), and the
> README below documents key generation for the live path instead.
> Total for steps 1–3 + 6–8: **1m 07s** (run 2, 2026-12-08 — step-sum; wall 2m 16s including one VM /tmp-full incident, see `proof/repo-checklist.md` §3). Target ≤ 5 min: **MET**.

```sh
# 1. Clone
git clone https://github.com/Dedek21/sponsorkit.git && cd sponsorkit

# 2. Contracts: build + test (39/39 pass, ~1 s; no network needed, lib/ vendored)
#    NOTE: no `forge install` — lib/forge-std is vendored in the repo.
cd contracts && forge build && forge test && cd ..

# 3. Configure — optional overrides only. The scripts read RPC_URL /
#    BUNDLER_URL from the environment and default to Atlantic + the public
#    bundler; no .env file is loaded by any script, and a private key
#    NEVER goes in .env (keys live in mode-600 JSON files only — see "Keys").
#    The dry-run (step 7) and verify (step 8) need nothing else.
#    To run the proof LIVE later, generate fresh throwaway keys first:
#      cast wallet new --json > wallets/deployer.json && chmod 600 wallets/deployer.json
#      cast wallet new --json > proof/account-b-key.json && chmod 600 proof/account-b-key.json
#      node -e "const fs=require('fs');const k=JSON.parse(fs.readFileSync('proof/account-b-key.json','utf8'));fs.writeFileSync('proof/account-b.json',JSON.stringify({address:k.data[0].address},null,2)+'\n')"
#    account-b.json must hold the same address as the B key — the script
#    refuses to run if they differ. (A fresh deployer key only works after
#    a fresh deploy, step 4, because activation txs are owner-only.)
export BUNDLER_URL=https://sponsorkit-bundler.dedek21.workers.dev/

# 4. Deploy — EXCLUDED from the timed total (needs faucet PHRS).
#    Claim test PHRS at https://port.pharos.xyz/faucet (max 0.05 PHRS /
#    12h, needs a browser wallet connect). ~0.03 PHRS covers deploy
#    (~0.006 gas) + 0.02 deposit + executor funding.
#    NOTE: `forge script --broadcast` does NOT work against the Atlantic
#    RPC (it fails fork-init with PARAM_VERIFY_ERROR). Use the viem
#    deploy script instead; it sends the same 6-tx sequence directly:
#    factory → paymaster → demo target → allowlist → deposit 0.02 → activate.
#    Put your fresh key in wallets/deployer.json (mode 600, see "Keys" above)
#    and edit EXPECTED_DEPLOYER in contracts/deploy-atlantic.mjs to match it
#    (the script refuses to run against a different address — by design).
cd contracts && npm install --no-save viem   # if viem is not already resolvable
node deploy-atlantic.mjs                     # writes deployments-atlantic.json
cd ..

# 5. Fund + activate — EXCLUDED from the timed total (part of the live
#    proof flow; needs the funded deployer from step 4). The live proof
#    runner (step 7, without --dry-run) does this: tops the paymaster
#    deposit up to 0.05 PHRS if low, sets the 3-tx demo policy if needed,
#    and calls activate(Account B smart account).

# 6. Bundler — the repo's own handleOps shim (the working path).
#    First generate a fresh throwaway executor key (mode 600):
#      cast wallet new --json > bundler/executor-key.json && chmod 600 bundler/executor-key.json
#    Then start the shim and check it answers (it needs the key file to
#    start; an unfunded executor is fine for the check — it only signs
#    when it actually submits a bundle):
#      cd bundler && npm install && node relayer/bundler-shim.mjs --port 3000 &
#      curl -s -X POST http://127.0.0.1:3000 -H 'content-type: application/json' \
#        -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'
#      # → {"jsonrpc":"2.0","id":1,"result":"0xa8231"} (chain 688689)
#    Or skip the local bundler entirely: the public Cloudflare Worker
#    bundler answers the same calls at $BUNDLER_URL (step 3).
#    ALTO DOES NOT WORK ON ATLANTIC — do not use ./start.sh expecting a
#    bundler: Alto exits 1 after ~12 s with "Failed to deploy
#    PimlicoSimulations contract — TransactionExecutionError: JSON is not
#    a valid request object" (eth_sendRawTransaction rejected by the RPC;
#    details errcode 80004, errmsg INVALID_ACCOUNT_ADDRESS), measured
#    2026-12-08. With --deploy-simulations-contract false Alto does start
#    and answers eth_chainId, but it cannot estimate or submit UserOps
#    without the simulation contract — smoke test only, not a bundler.

# 7. Proof: plan first (sends nothing), then verify the plan's live state
cd ../proof && npm install
node run-proof.mjs --dry-run                 # prints the plan + live state
#    (dry-run writes proof/proof-hashes.dry-run.json — it never touches
#    the live proof-hashes.json, so step 8 still verifies the real proof)
#    To run it LIVE (needs funded deployer + keys from step 3, and the
#    shim from step 6 or the public Worker as BUNDLER_URL):
#      node run-proof.mjs                    # activation, control tx, 3 sponsored
#                                            # UserOps, 4th-attempt denial, balances
#    The live run writes proof/proof-hashes.json (the submission proof).

# 8. Verify — must exit 0 (re-checks every recorded hash live + Account B
#    still 0 PHRS). Works from a fresh clone; needs no keys.
node verify-proof.mjs
```

Frontend (optional, untimed — dashboard + Proof panel):
```sh
cd ../frontend && npm install && npm run dev  # http://localhost:5173
```

Known reproduction gotchas (documented, not hidden):
- `forge script --broadcast` fails against this RPC — use
  `contracts/deploy-atlantic.mjs` (step 4).
- `deploy-atlantic.mjs` pins `EXPECTED_DEPLOYER` to the original deployer
  address; a fresh deployer must edit that one constant.
- The faucet is rate-limited (0.05 PHRS / 12h) and needs a browser wallet
  connect — it is the only step that cannot run from a terminal.
- Alto does not start on Atlantic (see step 6) — the working bundler
  paths are the public Worker and the local `handleOps` shim
  (`bundler/relayer/bundler-shim.mjs`); the `handleOps` relayer fallback
  is documented in `bundler/README.md`.
- `run-proof.mjs --dry-run` needs no keys (fixed 2026-12-08); the live
  run needs `wallets/deployer.json` + `proof/account-b-key.json` (mode
  600) plus a matching `proof/account-b.json` — see step 3.

## Repository layout

```
.
├── README.md                    # this file
├── SUBMISSION_PROOF.md          # live-filled proof (copy of proof/SUBMISSION_PROOF.md;
│                                # verify-proof.mjs exits 0, 5/5 VERIFIED)
├── .env.example                 # optional overrides only — never a key
├── contracts/                   # Foundry: QuotaPaymaster, DemoTarget, SimpleAccount + factory
│   ├── src/                     #   39 forge tests, all passing
│   ├── script/Deploy.s.sol      #   reference deploy script (forge script is broken vs this RPC — see above)
│   ├── deploy-atlantic.mjs      #   the deploy script that actually works (viem)
│   ├── deployments-atlantic.json#   live deployment record (real addresses + tx hashes)
│   └── verification/            #   flattened source + exact verify command (verification TBD)
├── bundler/                     # Pimlico Alto config + start.sh; handleOps relayer fallback
├── frontend/                    # Vite + React + viem dashboard (quota, activation, Proof panel)
│   └── src/generated-config.json#   synced from the live deployment (deployed: true)
├── sdk/                         # sponsorkit v0.1.0 — reusable SDK + CLI (viem only)
│   ├── src/                     #   quota reads, preflight(), sponsored-UserOp assembly
│   ├── test/                    #   43 offline tests + 3 live tests (46/46 with SPONSORKIT_LIVE_TEST=1)
│   └── sponsorkit.config.json   #   synced from the live deployment
├── proof/                       # run-proof.mjs, verify-proof.mjs, SUBMISSION_PROOF.md,
│                                # demo-script.md, summary.txt, account-b.json
└── wallets/                     # LOCAL ONLY, gitignored — never in the repo (see Keys)
```

## Configuration

Policy (live on-chain; change via the paymaster's owner-only setters,
`setPolicy` / `setDemoPolicy` — the deploy script sets the demo policy):

| Setting | Value |
|---|---|
| Daily gas cap / user | 0.005 PHRS (`5000000000000000` wei) |
| Daily tx cap / user | 3 |
| Global daily budget | 0.02 PHRS (`20000000000000000` wei) |
| Paymaster deposit | 0.02 PHRS per deploy (0.049230351 PHRS live at proof time) |
| Allowlisted targets | DemoTarget, official testnet USDC |

Config files (all committed, no secrets in any of them):
- `sdk/sponsorkit.config.json` — Atlantic defaults + live paymaster /
  factory / demo addresses (synced by `npm run sync-abi` in `sdk/`).
  Env overrides: `SPONSORKIT_PAYMASTER`, `SPONSORKIT_FACTORY`,
  `SPONSORKIT_DEMO_TARGET`, `SPONSORKIT_RPC_URL`, `SPONSORKIT_BUNDLER_URL`.
- `frontend/src/generated-config.json` — same addresses, synced by
  `frontend/scripts/sync-config.mjs` (refuses simulation/prediction files).
- `.env.example` — optional `RPC_URL` / `BUNDLER_URL` overrides.

## Judge verification steps

No trust needed — every claim below is checkable against Atlantic in under
a minute. (Source verification is pending, so the explorer's Read tab may
not be available yet; `cast` reads work regardless.)

```sh
export PAYMASTER=0x42fde424cc5e28a1d8eaf50a1a5448205673509e
export RPC=https://atlantic.dplabs-internal.com
export B=0x5aDfA1689723E9846Ecd76EAdD09c5Ea0f12B753   # Account B (smart account)

# 1. Policy is what the README claims (dailyGasCap, dailyTxCap, globalDailyBudget)
cast call $PAYMASTER "policy()(uint256,uint256,uint256)" --rpc-url $RPC
#    → (5000000000000000, 3, 20000000000000000)

# 2. Deposit backing sponsorship (live read at proof time: 0.049230351 PHRS;
#    it decreases as sponsorship is spent)
cast call $PAYMASTER "sponsorDeposit()(uint256)" --rpc-url $RPC
#    → 49230351000000000

# 3. Account B quota state (used today / remaining gas / global left)
cast call $PAYMASTER "txsUsedToday(address)(uint256)" $B --rpc-url $RPC
cast call $PAYMASTER "remainingToday(address)(uint256)" $B --rpc-url $RPC
cast call $PAYMASTER "remainingGlobalToday()(uint256)" --rpc-url $RPC

# 4. Account B holds 0 PHRS (before and after — see SUBMISSION_PROOF.md)
cast balance $B --rpc-url $RPC
#    → 0

# 5. Or use the SDK — same reads, human-readable:
cd sdk && npx sponsorkit quota $B

# 6. Re-run the proof plan (sends nothing) and the hash verifier:
cd proof && node run-proof.mjs --dry-run && node verify-proof.mjs
#    verify-proof.mjs exits 0 only if every hash in proof-hashes.json has a
#    live receipt with status 1 AND Account B is still 0 PHRS.
```

Live test evidence (run 2026-12-08, against the deployed paymaster):
- `sdk`: `npm test` → **43 pass, 0 fail** (3 live tests skipped by
  default); `SPONSORKIT_LIVE_TEST=1 npm test` → **46 pass, 0 fail** —
  policy reads, quota snapshot, and a preflight of an unactivated user
  returning `would-revert` ("not been activated"), no tx sent.
- `contracts`: `forge test` → **39 pass, 0 fail**.
- CLI, live: `sponsorkit quota 0x5aDf…B753` → activated, 3/3 txs used
  (remaining 0), gas spent 0.00051247 PHRS (cap 0.005), global budget
  left 0.019051295 PHRS, deposit 0.049230351 PHRS.

## Judging-criteria mapping

| Criterion (weight) | What SponsorKit shows |
|---|---|
| **Correctness & gasless proof — 40%** | Live Atlantic deployment; Account B stays 0 PHRS; sponsored tx hashes + control tx + activation tx in `SUBMISSION_PROOF.md`; every hash re-verified by `proof/verify-proof.mjs` (RPC receipt + explorer), 5/5 VERIFIED. |
| **Quota & abuse protection — 25%** | 3 boundaries enforced on-chain (per-user tx quota, per-user gas cap, global daily budget) + activation gate + target allowlist; 4th-attempt denial reverts with `QuotaExceeded`; quota state readable live (`txsUsedToday`, `remainingGlobalToday`). |
| **Reusability & integration — 20%** | Clean repo; this README; config examples; minimal deps (contracts: Foundry + vendored stdlib; SDK: viem only; frontend: Vite + viem); 5-minute reproduction path; bonus reusable piece: the `sponsorkit` SDK/CLI (quota reads, `preflight()`, sponsored-UserOp assembly) usable by any Atlantic builder. |
| **UX & polish — 15%** | Dashboard with quota counter, activation status, honest errors (revert reasons surfaced verbatim), Proof panel with explorer links; "activate once, run gasless afterwards — no gas prompt after activation". Demo video 119.97 s (link below). |

## Demo video

**Done — 119.97 s:** https://sponsorkit-demo.dedek21.workers.dev/demo.mp4
(MP4, 1280×950, 1.4 MB, hosted on Cloudflare Workers + KV).

Recorded 2026-12-08 from a second live run with a fresh demo Account B
(EOA `0x0Cd4ad2D479dC20a5893f5A55B7f923c39c10716`, smart account
`0xE4febaE3adC432982357D0FE7911d0Cf9e609B5B`) against the same paymaster
and the public bundler: pre-activation control rejected (`NotActivated`),
one paid activation, 3 sponsored `DemoTarget.increment()` txs, 4th attempt
rejected (`QuotaExceeded`), demo Account B at 0 PHRS throughout. Every hash
in the video is in `proof/demo-run-hashes.json` and §12 of
`SUBMISSION_PROOF.md`; the canonical submission proof (run 7, assigned
Account B `0x5aDfA1689723E9846Ecd76EAdD09c5Ea0f12B753`) is unchanged.
Script: `proof/demo-script.md`; runner: `proof/demo-run.mjs`.

## Submission proof

**Complete — verified 5/5.** `SUBMISSION_PROOF.md` (copy at the repo root,
source of truth in `proof/`) holds the live run: Account A activation tx,
Account B control tx (rejected `NotActivated`), 3 sponsored tx hashes, the
4th-attempt denial hash + `QuotaExceeded` reason, both boundaries with
before/after balances, explorer links. `proof/verify-proof.mjs` exits 0
only if every hash has a live receipt with status 1 AND Account B is still
0 PHRS — it does (5/5 VERIFIED, 2026-12-08).

Two-sentence summary (also in `proof/summary.txt`):

> SponsorKit is a reusable ERC-4337 sponsorship stack for Pharos Atlantic
> whose QuotaPaymaster implements the willPay decision on-chain: one sponsor
> activation unlocks gasless UserOps for a 0-PHRS user, bounded by a
> 3-tx/day/user quota, a per-user daily gas cap, and a global daily sponsor
> budget. Track 1 (Custom willPay Policy Contract); boundaries enforced are
> the per-user tx quota (3 succeed, 4th reverts with QuotaExceeded) and the
> global daily budget, with Account B verifiably staying at 0 PHRS.

## Keys — read this before touching anything

**This repo contains zero private keys, `.env` files, or mnemonics.** The
three key files below live locally only (mode 600) and are excluded by the
root `.gitignore` — a future `git add .` must never stage them:

| File (local only) | What it holds |
|---|---|
| `wallets/deployer.json` | Account A (deployer/sponsor) key |
| `bundler/executor-key.json` | Bundler executor key |
| `proof/account-b-key.json` | Account B key |

Pre-push gate (from `proof/repo-checklist.md` §4b): re-run the secrets scan
(`grep -rInEo "0x[0-9a-fA-F]{64}" --exclude-dir=node_modules --exclude-dir=.git .`
and triage every hit), then `git status --porcelain` must show none of the
three files, no `.env`, no `*.pem`. Last scan: 2026-12-08 — clean except the
three key files (gitignored) and public constants (tx hashes, bytecode,
curve constants, a zero dummy signature). The local-anvil simulation
artifacts in `contracts/broadcast/` were deleted at packaging time.

## Links

- Live demo (public frontend): https://spiffy-marshmallow-932434.netlify.app
- Challenge rules (Notion):
  https://daffy-helicona-72b.notion.site/Build-Gasless-on-Pharos-Developer-Challenge-42be6346f1e880538bc4d1da4389ca72
- Challenge announcement (X): https://x.com/pharos_network/status/2129639871715451294
- Pharos Atlantic explorer: https://atlantic.pharosscan.xyz
- Official faucet: https://port.pharos.xyz/faucet (max 0.05 PHRS / 12h)
- Registration form: https://forms.gle/7hU3vY5B9r3NMEKi7
- Submission form: https://forms.gle/MZh3wVj4VYKg8qb36
- Pharos docs: https://docs.pharos.xyz

## License

MIT — built for the Pharos "Build Gasless on Pharos" challenge.

