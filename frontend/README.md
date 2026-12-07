# SponsorKit — Gasless on Pharos Atlantic Testnet

Reusable ERC-4337 sponsorship dashboard for the Pharos **"Build Gasless on
Pharos"** developer challenge — **Track 1: Custom willPay Policy Contract**.
Free testnet only — no real money, no mainnet, no private keys anywhere in
this repo. **Target submission: 16 Dec 2026.**

- **Chain:** Pharos Atlantic Testnet — chain ID **688689**,
  RPC `https://atlantic.dplabs-internal.com`,
  explorer `https://atlantic.pharosscan.xyz`
- **EntryPoint:** v0.7 `0x0000000071727De22E5E9d8BAf0edAc6f37da032`
- **Testnet USDC:** `0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B` (6 decimals)
- **Stack:** Vite + React + TypeScript, `viem` + `permissionless.js`
  (SimpleAccount, custom QuotaPaymaster paymaster, self-hosted Alto bundler)

## What it does

1. **Connect wallet** — injected EOA via viem, with a switch/add-Atlantic-network helper.
2. **One-time sponsor activation** — the paymaster's `activate(user)` is
   owner-only, so the sponsor (Account A) activates a user's smart account
   once with a normal paid tx. Until then the willPay contract rejects that
   user's UserOps with `NotActivated`. After activation, **run gasless
   afterwards — no gas prompt after activation**: the first sponsored UserOp
   deploys the counterfactual SimpleAccount via the factory and the paymaster
   pays the deployment gas; the account starts with 0 PHRS.
3. **Quota dashboard — the willPay boundary (25% of the score)** — headline:
   **3 sponsored tx per 24h** per user, with a used/remaining counter
   (`txsUsedToday` / `policy().dailyTxCap`), activation status (paymaster
   `activated` registry), per-user gas cap
   remaining, gas spent today, and global sponsor budget remaining (paymaster
   deposit). Live reads from the paymaster; a view that doesn't exist on the
   deployed contract shows `n/a` — never a guessed number. If contracts aren't
   deployed yet, the UI says so instead of showing fake data.
4. **Send 1 USDC gaslessly** — `USDC.transfer(recipient, 1_000_000)` from the
   smart account, sponsored by the willPay policy contract; receipt + PharosScan link shown.
5. **Over-quota denial demo** — attempts a sponsored UserOp with the fee inflated
   ~1000× so the required prefund exceeds the remaining per-user gas cap (and
   once 3/3 tx are used, the tx-count boundary rejects it instead). The
   **revert reason is surfaced verbatim**, next to the live on-chain counter
   proving the cap was hit.
6. **On-chain proof panel** — Account A activation tx, Account B control tx,
   Account B sponsored tx hashes, and the 4th-attempt denial, each linked to
   PharosScan. Sourced from `proof/proof-hashes.json` (see Configuration);
   shows "pending" until the proof packager produces real hashes.
7. **How it works / judge verification** — deployed addresses + explorer links.

## Configuration

All contract addresses live in one place: `src/config.ts`, fed by
`src/generated-config.json`. That file is regenerated on every build by
`scripts/sync-config.mjs` (the `prebuild` step) from
`../contracts/deployments-atlantic.json` when the contracts agent has written
it. Until then it holds clearly-marked zero-address placeholders and the app
runs in its honest "contracts not deployed yet" state. The same script syncs
`../proof/proof-hashes.json` → `src/generated-proof.json` for the proof panel
(`accountB`, `accountAActivationTx`, `accountBControlTx`,
`accountBSponsoredTxs[]`, `fourthAttemptDenialTx`,
`fourthAttemptDenialReason`); missing file = "proof pending" placeholders.

To wire it up manually (or for a different deployment), either drop a
`deployments-atlantic.json` in `../contracts/` with any of these keys —
`paymaster` / `quotaPaymaster`, `simpleAccountFactory` / `factory`,
`demoTarget`, `bundlerUrl`, `entryPoint` — and rebuild, or set Vite env vars:

```bash
VITE_PAYMASTER_ADDRESS=0x...
VITE_FACTORY_ADDRESS=0x...
VITE_DEMO_TARGET_ADDRESS=0x...
VITE_BUNDLER_URL=https://your-alto-bundler/...
```

The paymaster read ABI in `src/config.ts` (`policy`, `quotaOf`, `activated`,
`remainingToday`, `spentToday`, `txsUsedToday`, `sponsorDeposit`,
`remainingGlobalToday`, `owner`, `Sponsored` event) matches the deployed
willPay policy contract — verified live 2026-12-08. Note: the contract has no
`dailyTxLimit` / `dailyCap` / `perTxCap` views (those selectors revert); the
caps come from the single `policy()` tuple
`(dailyGasCap, dailyTxCap, globalDailyBudget)`, and there is no per-tx cap —
the dashboard shows the EntryPoint sponsor deposit instead. If a name differs,
that tile shows `n/a`. The headline boundary is **3
sponsored tx per user per 24h** (`DAILY_TX_LIMIT_FALLBACK` in `src/config.ts`,
overridden by the on-chain `policy().dailyTxCap` when present).

## Track 1 — willPay policy, in one line

The paymaster is a custom willPay policy contract: for every UserOp it decides
on-chain whether the sponsor will pay, based on quota rules (3 sponsored tx /
24h per user, per-user gas cap, global sponsor budget). A UserOp outside the
rules reverts / is rejected with a visible reason — that is the quota &
abuse-protection boundary the challenge scores at 25%.

## Develop & build

```bash
npm install
npm run dev      # local dev server
npm run build    # tsc + vite build → dist/ (runs sync-config first)
npm run preview  # serve the production bundle locally
```

## Deploy (free)

```bash
npx vercel --yes --prod   # Vercel free tier (one-time login on first run)
```

or serve `dist/` from any static host (e.g. GitHub Pages via the `dist/`
folder). No secrets, no env vars required for a placeholder build.

## Security notes

- The user's EOA only *signs* UserOperations; it never pays gas and never
  holds funds. The smart account holds 0 PHRS by design.
- No private keys, seeds, or session tokens are in this repo, in logs, or in
  chat. Never add any.
- Testnet only: the Atlantic chain ID (688689) is hardcoded; the app refuses
  to run against any other chain.
