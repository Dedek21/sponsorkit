# SponsorKit — Repo Assembly Checklist (Pharos "Build Gasless on Pharos")

**Target: 1st place (500 PROS). Submit by 16 Dec 2026.**
**Status as of 2026-12-08 ~00:45 WIB: NOT READY TO PUSH — see blockers in §5.**
**GitHub repo creation/push: BLOCKED on the parent's GitHub account decision — prepare locally only, do not push.**

## 1. Required repo contents

| Item | Required contents | Status |
|---|---|---|
| Root `README.md` | Architecture diagram, setup, config example, judge verification steps, **willPay framing** (Track 1), deployed addresses, demo + repo links | ❌ **MISSING** — no root README exists yet (only `contracts/`, `bundler/`, `frontend/` READMEs). Must be written at assembly time; it cannot be finished until deployments + frontend URL exist. Sections required: (1) what SponsorKit is + Track 1 willPay framing, (2) architecture (EOA → UserOp → Alto → EntryPoint → QuotaPaymaster → DemoTarget/USDC), (3) 5-min reproduction (§3 below), (4) config example (`.env.example`, policy values), (5) judge verification steps (read `activated()`, `quotaOf()`, `spentGlobalToday()` on the explorer + re-run `proof/run-proof.mjs --dry-run` + `proof/verify-proof.mjs`), (6) deployed addresses table, (7) demo video link. |
| `SUBMISSION_PROOF.md` (repo root — copy of `proof/SUBMISSION_PROOF.md`) | Account A activation tx, Account B control txs, sponsored tx hashes, both boundary tests, before/after balances, explorer links, per-boundary on-chain change notes | 🟡 **TEMPLATE READY, UNFILLED** — `proof/SUBMISSION_PROOF.md` is complete as a template; every hash/balance is a marked `PLACEHOLDER`. Filled only by a live `run-proof.mjs` + `verify-proof.mjs` run. Copy it to the repo root at assembly time (keep the `proof/` original as the source of truth). |
| `contracts/` | `QuotaPaymaster.sol` (willPay policy), `DemoTarget.sol`, `SimpleAccount` + factory, Foundry tests, deploy script, `deployments-atlantic.json` | 🟡 Contracts + tests exist; **not deployed** — no `deployments-atlantic.json` yet. Deploy blocked on faucet PHRS (see §5). |
| `bundler/` | Alto config + start script, `handleOps` relayer fallback (`relayer/relay.mjs`), README | 🟡 Present; end-to-end sponsored UserOp not yet proven live (blocked on deployment). |
| `frontend/` | Vite + viem + permissionless dashboard, activation flow, gasless USDC send, quota panel, Proof panel | 🟡 Present (`dist/` builds); **not deployed** — no public URL yet (Vercel deploy pending). Demo video records against it. |
| `sdk/` (NEW — being built in parallel) | Reusable SDK/CLI package for the 20% reusability score: programmatic `willPay` policy client, quota reads, sponsored-send helper, CLI | ❌ **NOT PRESENT YET** — `~/workspace/pharos-challenge/sdk/` does not exist as of this writing. At assembly time: (1) confirm the SDK dir exists with its own README + `package.json` + example, (2) run the secrets scan over it (§4), (3) include it in the repo and link it from the root README's reusability section, (4) confirm it has no dependency on any key file. Do NOT list it in the README until it exists. |
| `proof/` | `run-proof.mjs`, `verify-proof.mjs`, `SUBMISSION_PROOF.md`, `demo-script.md`, `summary.txt`, `account-b.json`, `proof-hashes.json` + `proof-verification.json` (generated live) | 🟡 Scripts + docs ready; `proof-hashes.json` / `proof-verification.json` generated only by the live run. `account-b-key.json` stays local (see §4). |
| `.gitignore` (repo root) | Keys / `.env` / build artifacts excluded | ✅ **CREATED** — `~/workspace/pharos-challenge/.gitignore` (covers `wallets/`, `bundler/executor-key.json`, `proof/account-b-key.json`, `*.pem`, `.env*`, `node_modules/`, `dist/`, `contracts/cache|out|broadcast/`). NOTE: it also excludes local working notes (`build-log.md`, `challenge-rules.md`, `research.md`) — reversible judgment call; remove those three lines if the parent wants the notes in the public repo. |
| `2–3 sentence summary` | What was built, Track 1, boundaries enforced | ✅ **READY** — `proof/summary.txt` (2 sentences, sharp; reuse verbatim in the submission form). |
| Demo video/GIF ≤ 2 min | Activate-once then run gasless, full story, no dead time | 🟡 **SCRIPT READY** — `proof/demo-script.md` (6 shots, 120 s budget). Recording itself is a parent-browser task; not recorded yet. |

## 2. Quality bar (judging weights) — where each item stands

- **Correctness & gasless proof (40%):** proof is airtight *by construction* — `run-proof.mjs` reads every balance from the chain and `verify-proof.mjs` re-checks every hash live (RPC receipt + explorer HTTP 200) and re-reads Account B's PHRS at verification time. Unverifiable hashes are reported UNVERIFIED, never presented as proof. **But: zero live hashes exist yet** — the score is 0 until the live run lands.
- **Quota & abuse protection (25%):** both boundaries are scripted with success AND denial + revert reasons + on-chain state change (counter freeze at 3, `spentGlobalToday` movement). **But: not demonstrated on-chain yet.**
- **Reusability & integration (20%):** contracts + bundler + frontend + SDK (pending) + a genuine 5-min reproduction path — **but the reproduction path has NOT been tested end-to-end yet** (see §3).
- **UX & polish (15%):** summary is sharp; demo script has no dead time; frontend has quota panel + honest errors. **But: frontend URL + video do not exist yet.**

## 3. 5-minute reproduction path — TEST STATUS: ✅ PASSED (run 2, 2026-12-08, total 1m 07s ≤ 5 min)

**Run 1 (2026-12-08 ~13:07–13:13 WIB, fresh dir `/tmp/sponsorkit-repro-20261208-1310`, HEAD `062f3fe2` confirmed):** followed the README literally. Clone 3 s, `forge build` 3 s, `forge test` 39/39 pass <1 s, `verify-proof.mjs` exit 0 (5/5 VERIFIED) in 8 s — but three steps FAILED as written:
- Step 3 (configure): no `PRIVATE_KEY` field in `.env.example`; nothing in the repo loads `.env`.
- Step 6 (bundler): `./start.sh` → "Permission denied" (mode 100644 in repo); `bash start.sh` → "ERROR: executor key file not found: ./executor-key.json". Alto with a fresh throwaway executor key exits 1 after ~12 s ("Failed to deploy PimlicoSimulations contract — TransactionExecutionError: JSON is not a valid request object", errcode 80004 INVALID_ACCOUNT_ADDRESS). Alto with `--deploy-simulations-contract false` starts and answers `eth_chainId` 0xa8231 but cannot estimate/submit. The local shim starts in ~2 s and answers `eth_chainId` 0xa8231 + `eth_supportedEntryPoints` [EntryPoint v0.7].
- Step 7 (dry-run): `ERROR: Account A (deployer) key file not found: .../wallets/deployer.json` — the script loaded both keys before any dry-run logic.

**Run 2 (2026-12-08 ~13:15–13:22 WIB, fresh dir `/tmp/sponsorkit-repro-20261208-1330`, HEAD `1aebb238` — the fixed commit):** followed ONLY the fixed README. ALL steps passed. Step-sum total **1m 07s** (wall 2m 16s including one environment incident, see below). Dry-run needed NO keys and did NOT touch the live `proof-hashes.json` (checksum verified unchanged; plan went to `proof-hashes.dry-run.json`). `verify-proof.mjs` exit 0, 5/5 VERIFIED. One environment incident, NOT a repo bug: run 2's first bundler `npm install` failed after 8 s because the VM's `/tmp` (512 MB tmpfs) was 100% full from run 1's leftover clone (445 MB of node_modules); after deleting it, the redo install took 33 s and passed. A fresh machine with free disk will see a single install of ~10–33 s.

Fixes (all in the repo, 2026-12-08): README steps 3 + 6 rewritten; `run-proof.mjs` loads keys live-only AND its dry-run writes proof-hashes.dry-run.json instead of clobbering proof-hashes.json (which broke step 8); `bundler/start.sh` made executable; `bundler/README.md` §1 corrected. Run 2 repeats from scratch following ONLY the fixed README.

### Protocol (fresh account, following ONLY the README)

| Step | Command / action | Run 1 | Run 2 |
|---|---|---|---|
| 1. Clone | `git clone <repo-url> && cd sponsorkit` (HEAD 1aebb238) | 3 s ✅ | 5 s ✅ |
| 2. Contracts | `cd contracts && forge build && forge test` (no `forge install` — lib vendored) | build 3 s ✅, test 39/39 <1 s ✅ | build 3 s ✅, test 39/39 <1 s ✅ |
| 3. Configure | Set `BUNDLER_URL` (public Worker); keys only for live runs (see README) | ❌ no PRIVATE_KEY field; nothing reads .env | 0 s ✅ |
| 4. Deploy | `node deploy-atlantic.mjs` (excluded — faucet-dependent) | — (excluded) | — (excluded) |
| 5. Fund + activate | Live proof flow (excluded — needs funded deployer) | — (excluded) | — (excluded) |
| 6. Bundler | Generate executor key; start shim; `eth_chainId` → 0xa8231 (Alto does NOT work — see README) | ❌ start.sh not executable; no key file; Alto exits 1 | keygen 0 s + npm install 33 s + shim start ~5 s ✅ |
| 7. Proof dry-run | `cd proof && npm install && node run-proof.mjs --dry-run` (sends nothing) | ❌ deployer key file not found | npm install 4 s + dry-run 10 s ✅ exit 0, no keys, live proof untouched |
| 8. Verify | `node verify-proof.mjs` — must exit 0 | 8 s ✅ 5/5 VERIFIED | 7 s ✅ 5/5 VERIFIED |
| **Total (1–3 + 6–8)** | **Target: ≤ 5 min** | **n/a (3 steps failed)** | **1m 07s ✅** |

**Rules for the timed run:** fresh account, no prior knowledge, only the README.
Every step that fails or is unclear gets FIXED in the README/code and the run is
repeated from scratch. Record the final timings in the table above and paste
them into the root README's reproduction section. If any step cannot be verified
(e.g. faucet limits), report it to the parent instead of silently dropping it.

## 4. Secrets scan — 2026-12-08 ~00:45 WIB (whole `~/workspace/pharos-challenge` tree)

**Result: 🔴 SECRETS PRESENT LOCALLY — DO NOT PUSH until §4b is satisfied.**
(No git repo exists yet, so nothing has been committed. The danger is a future
`git add .` at the tree root.)

### 4a. Real secrets found (local files, mode 600 — NEVER paste their values anywhere)

| File | Contents | Risk if committed |
|---|---|---|
| `wallets/deployer.json` | Account A (deployer) private key | Full control of the sponsor/deployer wallet |
| `bundler/executor-key.json` | Bundler executor private key (cast format) | Control of the bundler executor |
| `proof/account-b-key.json` | Account B private key | Control of the sponsored user's smart account |

### 4b. Pre-push gate (ALL must be true before `git push`)

- [ ] Root `.gitignore` present and covers all three files above ✅ (created — see §1)
- [ ] `git status --porcelain` (after `git init` + `git add .`) shows **none** of the three files, no `.env`, no `*.pem`
- [ ] Re-run the scan: `grep -rInEo "0x[0-9a-fA-F]{64}" --exclude-dir=node_modules --exclude-dir=.git .` — every hit triaged (see 4c)
- [ ] `proof/proof-hashes.json` + `proof/proof-verification.json` contain hashes/addresses only — no keys (they are generated without keys by design; verify by inspection)
- [ ] SDK dir (when it lands) scanned the same way

### 4c. 0x+64-hex hits triaged as NOT secrets (safe to commit)

All other `0x` + 64-hex matches are inside `contracts/lib/forge-std/` (vendored
library): secp256k1 curve constants (`StdSecp256k1.sol`), test fixtures and
broadcast-log fixtures (`test/fixtures/broadcast.log.json`, `StdJson.t.sol`,
`StdUtils.t.sol`), plus `contracts/src/libs/ECDSA.sol` (a curve constant).
These are public constants/test data, not keys. No mnemonic/seed phrase was
found anywhere outside the three key files. No `.env` files exist in the tree.

## 5. Blockers (nothing below is a silent drop — each is owned)

| # | Blocker | Owner / next step |
|---|---|---|
| 1 | **Faucet PHRS for deployer `0xB9BA…`** — 0 PHRS; official faucet https://port.pharos.xyz/faucet needs a browser wallet connect | Parent browser task (already requested in build-log). Nothing deploys until funded. |
| 2 | **Contracts not deployed** — no `deployments-atlantic.json`; `run-proof.mjs` refuses to run live until it exists | Contracts subagent (deploy once funded) |
| 3 | **Frontend not deployed** — no public URL for the demo video or README | Frontend subagent / parent (Vercel free tier) |
| 4 | **Root README missing** — cannot be finished until 2 + 3 land | Repo assembly (parent) |
| 5 | **SDK package not present** — `sdk/` does not exist yet | SDK subagent (parallel build) |
| 6 | **GitHub account decision pending** — which account hosts the public repo (+ the form's GitHub Profile URL) | Parent decision — **repo creation/push waits on this** |
| 7 | **USDC for the demo variant** — Account A holds 0 testnet USDC (checked: not yet — will be read live); the proof script falls back to `DemoTarget.increment()` if unfunded | Fund Account A with Atlantic testnet USDC, or accept the DemoTarget variant and say so in the proof |
| 8 | **Registration form not submitted** — needs GitHub/Discord/Telegram identity decisions (see build-log) | Parent browser task |

## 6. Pre-submission sign-off (all boxes must be ticked)

- [ ] Live `run-proof.mjs` run completed; `proof/proof-hashes.json` written
- [ ] `verify-proof.mjs` exits 0; `proof/proof-verification.json` says ALL VERIFIED
- [ ] `SUBMISSION_PROOF.md` filled (no `PLACEHOLDER` left) and copied to repo root
- [x] Demo video recorded per `demo-script.md`, hashes match `proof/demo-run-hashes.json` (+ §12 of SUBMISSION_PROOF.md) — 119.97 s, https://sponsorkit-demo.dedek21.workers.dev/demo.mp4
- [ ] Timed reproduction (§3) executed from the README alone, ≤ 5 min, timings recorded — BLOCKED on builder go-ahead (see §3)
- [ ] SDK included and scanned (§1, §4b)
- [ ] Root README complete with willPay framing + judge verification steps
- [ ] Secrets scan re-run clean (§4b) + `git status` shows no key files
- [ ] GitHub account decision made; repo public; commit hash recorded for the submission form
- [ ] Summary (`proof/summary.txt`) pasted verbatim into the submission form
