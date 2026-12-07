# SponsorKit

Reusable ERC-4337 sponsorship toolkit for the **QuotaPaymaster willPay policy
contract** on Pharos Atlantic Testnet — built for the Pharos **"Build Gasless
on Pharos"** developer challenge, **Track 1: Custom willPay Policy Contract**.

Free testnet only (chain ID 688689). No mainnet, no real money, no private
keys anywhere in this package. The SDK never signs anything and never holds a
key — it reads quota state, simulates the willPay decision, and assembles
UserOps. Signing and sending are the caller's job.

## What it is

The QuotaPaymaster is a standalone sponsor policy contract: it implements the
willPay decision — in EIP-4337 v0.7 Paymaster style as
`validatePaymasterUserOp` — and refuses sponsorship when the user was never
activated, the target isn't allowlisted, or a quota would be exceeded
(per-user daily tx quota, per-user daily gas cap, global daily sponsor
budget). SponsorKit is the reusable off-chain half of that contract: any
builder on Atlantic can point it at the paymaster and get quota reads,
preflight verdicts, and sponsored UserOps without re-implementing the
plumbing.

## Install

```sh
npm install sponsorkit   # once published; for now, from this repo:
npm install ./sdk         # or: cd sdk && npm install && npm run build
```

Requires Node ≥ 20. One dependency: [viem](https://viem.sh/) (the frontend
uses the same version, `^2.58`). No bundler, no framework, no other deps.

## 5 minutes: from zero to a quota check

```sh
git clone <repo> && cd <repo>/sdk
npm install
npm run build            # also runs sync-abi (see below)

# 1. See what's configured (works offline — no paymaster needed)
npx sponsorkit addresses

# 2. Once the QuotaPaymaster is deployed, sync its address + ABI in:
npm run sync-abi         # reads ../contracts/deployments-atlantic.json

# 3. Check a user's quota
npx sponsorkit quota 0x5aDfA1689723E9846Ecd76EAdD09c5Ea0f12B753
```

```text
Quota for 0x5aDfA1689723E9846Ecd76EAdD09c5Ea0f12B753 — Pharos Atlantic Testnet (chain 688689)
  Activated by sponsor: yes
  Sponsored txs today:  3 / 3 (remaining 0)
  Gas spent today:      0.00051247 PHRS (cap 0.005 PHRS)
  Global budget left:   0.019051295 PHRS today
  Paymaster deposit:    0.049230351 PHRS (EntryPoint balance)
```

Or from code:

```ts
import { createSponsorKit } from 'sponsorkit'

const kit = createSponsorKit() // reads sponsorkit.config.json / env vars

// Quota snapshot: caps, used today, remaining, activation, deposit
const q = await kit.quotaOf('0x5aDfA1689723E9846Ecd76EAdD09c5Ea0f12B753')
console.log(`${q.txCount}/${q.txCap} txs used, ${q.remainingTx} left`)

// Preflight a UserOp — sponsored / would-revert / quota-exceeded + reason.
// Simulates only; no transaction is sent.
const verdict = await kit.preflight(userOp)
console.log(verdict.verdict, '-', verdict.reason)

// Build a sponsored UserOp (paymaster set, ready for any bundler)
const sponsored = kit.buildSponsoredUserOp({
  sender: accountAddress,
  nonce: 0n,
  callData: '0x...', // e.g. SimpleAccount execute(...) calldata
  maxFeePerGas: await kit.client.getGasPrice(),
  maxPriorityFeePerGas: 0n,
})
```

## Configuration

`sponsorkit.config.json` (shipped with Atlantic defaults as the example) or
environment variables. Precedence: programmatic overrides > env vars >
config file > Atlantic defaults.

| Field | Default / meaning |
|---|---|
| `chainId` | `688689` (Pharos Atlantic Testnet) |
| `rpcUrl` | `https://atlantic.dplabs-internal.com` |
| `entryPoint` | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` (EntryPoint v0.7) |
| `paymaster` | zero address until deployed — **must be set** (or `SPONSORKIT_PAYMASTER`) before any live call |
| `factory` | zero address until deployed (`SPONSORKIT_FACTORY`) |
| `demoTarget` | zero address until deployed (`SPONSORKIT_DEMO_TARGET`) |
| `bundlerUrl` | empty until the bundler is up (`SPONSORKIT_BUNDLER_URL`) |
| `usdc` | `0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B` (official Atlantic testnet USDC) |
| `explorerUrl` | `https://atlantic.pharosscan.xyz` |

Other env vars: `SPONSORKIT_CONFIG` (path to a config file),
`SPONSORKIT_RPC_URL`, `SPONSORKIT_ENTRYPOINT`, `SPONSORKIT_USDC`,
`SPONSORKIT_EXPLORER_URL`, `SPONSORKIT_CHAIN_ID`.

The loader searches `./sponsorkit.config.json` (cwd), then the config shipped
with the package. An invalid address in config/env is rejected with a clear
error — never silently used.

## API reference

All functions are in `src/index.ts`. Reads are `eth_call` only; nothing
sends a transaction.

### `createSponsorKit(opts?)`

Loads config and returns a bound client:

```ts
const kit = createSponsorKit() // { configPath?, overrides? }
kit.config        // effective SponsorKitConfig
kit.client        // viem PublicClient on the configured RPC
await kit.quotaOf(user)        // QuotaSnapshot
await kit.remainingToday(user) // bigint wei
await kit.txsUsedToday(user)   // bigint
await kit.sponsorDeposit()     // bigint wei (EntryPoint balance)
await kit.policy()             // { dailyGasCap, dailyTxCap, globalDailyBudget }
await kit.preflight(userOp)    // PreflightResult
kit.buildSponsoredUserOp(input) // SponsoredUserOp (pure, no RPC)
```

### Quota reads (`src/quota.ts`)

| Function | Returns |
|---|---|
| `quotaOf(client, config, user)` | `{ gasCap, txCap, spent, txCount, remainingGas, remainingTx }` |
| `getQuotaSnapshot(client, config, user)` | above + `activated`, `remainingGlobal`, `deposit` |
| `remainingToday(client, config, user)` | wei of daily gas quota left |
| `txsUsedToday(client, config, user)` | sponsored txs used today |
| `spentToday(client, config, user)` | wei of gas burned today |
| `remainingGlobalToday(client, config)` | wei of global daily budget left |
| `sponsorDeposit(client, config)` | EntryPoint deposit backing sponsorship |
| `policy(client, config)` | `{ dailyGasCap, dailyTxCap, globalDailyBudget }` |
| `isActivated(client, config, user)` | whether the sponsor activated this user |

Daily windows are keyed by `block.timestamp / 1 days` on-chain and reset
lazily — "today" means the current UTC day window.

### `preflight(client, config, userOp)` (`src/preflight.ts`)

Simulates the willPay decision **without sending a transaction** and returns:

```ts
{
  verdict: 'sponsored' | 'would-revert' | 'quota-exceeded',
  reason: string,          // human-readable, safe to show to a user
  userOpHash: Hex,
  maxCost: bigint,         // EntryPoint v0.7 prefund: (all gas limits) * maxFeePerGas
  checks: { activated, paymasterMatches, txsUsed, txCap,
            remainingGas, remainingGlobal, deposit, maxCost },
}
```

Steps: (1) cheap on-chain reads first — activation, quota snapshot, global
budget, deposit; most denials are decided here with exact numbers.
(2) The real willPay simulation: an `eth_call` to
`validatePaymasterUserOp(packedUserOp, userOpHash, maxCost)` with the
EntryPoint as the simulated caller (`account: entryPoint`), so the
paymaster's `onlyEntryPoint` guard is satisfied in simulation and the call
runs the exact checks a bundler would hit. A revert is decoded against the
paymaster ABI and mapped: `QuotaExceeded` / `DailyGasCapExceeded` /
`GlobalBudgetExceeded` → `quota-exceeded`; `NotActivated` /
`TargetNotAllowed` / `UnknownCallSelector` / `MalformedCallData` → 
`would-revert`. A clean return → `sponsored`.

Pure helpers (unit-tested, no RPC): `mapErrorNameToVerdict`,
`mapRevertDataToVerdict`, `mapSimulationErrorToVerdict`, `extractRevert`.

### `buildSponsoredUserOp(input, config)` (`src/userop.ts`)

Pure assembly of a viem v0.7 `UserOperation` with the configured paymaster
set. `maxFeePerGas` / `maxPriorityFeePerGas` are **required** — no silent
default, because the fee changes `maxCost`, which is what the quota check
measures. Fetch them from the RPC first
(`client.getGasPrice()` / `estimateFeesPerGas()`). Gas-limit defaults are
documented in `DEFAULT_GAS_LIMITS` (200k call / 200k verification / 50k
pre-verification / 100k paymaster verification / 50k paymaster postOp).
`signature` defaults to `'0x'` — sign with `getUserOperationHash` + the
account owner, then send via any bundler's `eth_sendUserOperation`.

Related pure helpers: `userOpMaxCost(userOp)` (the exact v0.7 prefund
formula), `packUserOp(userOp)` (packed struct for simulation calls),
`getPaymasterAndData(userOp)`, `normalizeUserOp(json)` (accepts a UserOp in
either the viem/unpacked shape or the on-chain packed shape and returns the
viem shape — useful for loading UserOps from files or explorer data).

## CLI

Built to `dist/` (`npm run build`); run as `npx sponsorkit ...` after
`npm link`, or `node dist/cli.js ...` / `./dist/cli.js ...` directly. Also
runnable uncompiled in dev: `npm run cli -- <args>` (tsx).

```sh
sponsorkit quota <user-address> [--config <path>] [--json]
sponsorkit check --userop <file.json> [--config <path>] [--json]
sponsorkit addresses [--config <path>] [--json]
```

- `quota` prints used/remaining/caps, activation status, global budget left,
  and the paymaster deposit, with explorer links.
- `check` loads a UserOp JSON (unpacked or packed shape), runs preflight,
  prints the verdict + reason, and exits `0` sponsored · `1` would-revert ·
  `2` quota-exceeded · `3` usage/input/RPC error.
- `addresses` prints the configured addresses + explorer links. It never
  touches the network.

If the paymaster isn't configured yet, `quota`/`check` fail cleanly with an
error telling you to deploy and run `npm run sync-abi` — they never pretend
to check against a zero address.

## Syncing the real ABI + addresses

```sh
npm run sync-abi   # or: npm run build (runs it as prebuild)
```

`scripts/sync-abi.mjs` regenerates `src/paymaster-abi.json` from the real
compiled artifact `../contracts/out/QuotaPaymaster.sol/QuotaPaymaster.json`
(50 entries, verified against the required function/error list) and fills in
`paymaster` / `factory` / `demoTarget` in `sponsorkit.config.json` from
`../contracts/deployments-atlantic.json` — **only** when that file describes
a real Atlantic deployment.

Safety gate (regression-tested): the contracts agent first writes a
**local-anvil simulation** of the deployment (`status:
SIMULATED_ON_LOCAL_ANVIL_NOT_DEPLOYED_ON_ATLANTIC`, addresses are predicted
CREATE addresses). The sync script refuses to copy those — a simulation is
not a deployment — and the config keeps its zero placeholders until the real
deploy lands. If the artifacts don't exist yet, the script says so cleanly,
exits 0, and the package still builds/tests against the documented-interface
stub ABI transcribed from `contracts/src/QuotaPaymaster.sol`.

## Tests

```sh
npm test            # node:test, 43 offline tests, 3 live tests skipped
```

Offline tests cover verdict mapping (every paymaster custom error),
`userOpMaxCost` / `packUserOp` packing, `buildSponsoredUserOp` fields and
validation, `normalizeUserOp` round-trips, config loading (file/env/
overrides, invalid values rejected), the full preflight decision tree
against a stub client (no network), and the sync-abi safety gate.

Live tests (`test/preflight-live.test.ts`) are skipped by default and never
fake a result:

```sh
SPONSORKIT_LIVE_TEST=1 npm test   # needs a real deployed paymaster configured
```

They do read-only `eth_call`s against Atlantic and assert real on-chain
state (policy values, quota snapshot, preflight of an unactivated user).

## Current status (2026-12-08, updated after the real Atlantic deploy)

- The QuotaPaymaster ABI is synced from the **real compiled artifact**
  (`contracts/out/QuotaPaymaster.sol/QuotaPaymaster.json`, 50 entries).
- The contracts **are deployed on Atlantic** (2026-12-08; paymaster
  redeployed the same day after a ValidationDataLib fix) and
  the config is synced from the real deployment (`npm run sync-abi`):
  paymaster `0x42fde424cc5e28a1d8eaf50a1a5448205673509e`, factory
  `0x4bee5c43aea747eb504250cb4ad28ba6543b9c20`, demo target
  `0x4b038ad9860ad4fd6365f98ffc3d15a3b3affee7`. Deposit 0.049230351 PHRS
  live at proof time;
  policy: daily gas cap 0.005 PHRS, 3 tx/day/user, global daily budget
  0.02 PHRS. See `../contracts/deployments-atlantic.json`.
- Tests: `npm test` → **43 pass, 0 fail** (3 live tests skipped by
  default); `SPONSORKIT_LIVE_TEST=1 npm test` → **46 pass, 0 fail**
  against the live paymaster — policy reads, quota snapshot, and a
  preflight of an unactivated user returning `would-revert`
  ("not been activated"), no tx sent.
- CLI verified live: `sponsorkit quota <user>` reads real on-chain state
  (Account B `0x5aDf…B753`: activated, 3/3 txs used (remaining 0),
  gas spent 0.00051247 PHRS, global budget left 0.019051295 PHRS,
  deposit 0.049230351 PHRS).
- EntryPoint v0.7 (`0x0000000071727De22E5E9d8BAf0edAc6f37da032`) verified live
  on Atlantic (chain 688689).
- Source verification on atlantic.pharosscan.xyz: **not done yet** — POSTs
  to the SocialScan verify API return 403 from this VM (GETs work; the
  endpoint is right, the egress is filtered). Exact retry command +
  flattened source are in `../contracts/verification/VERIFY.md`; needs a
  normal browser/machine.

## License

MIT — built for the Pharos "Build Gasless on Pharos" challenge.
