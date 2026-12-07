# SponsorKit — contracts

Reusable ERC-4337 sponsorship tool for the Pharos **"Build Gasless on Pharos"**
developer challenge — **Track 1: Custom willPay Policy Contract**. Free testnet
only (Pharos Atlantic Testnet, chain ID 688689). No mainnet, no real money,
never the user's wallets.

## Contracts (`src/`)

| Contract | What it does |
|---|---|
| `QuotaPaymaster.sol` | The **willPay sponsor policy contract**: a standalone policy contract implementing the willPay(...) decision in EIP-4337 v0.7 Paymaster style (`validatePaymasterUserOp`), funded with an EntryPoint deposit and attached to EntryPoint as the paymaster of sponsored UserOps. Owner-set policy: per-user daily tx quota (default demo: **3 sponsored tx per user per 24h**), per-user daily gas cap (wei), global daily sponsor budget (wei), target allowlist. `validatePaymasterUserOp` reverts (refuses sponsorship) when the user was never activated, the target isn't allowlisted, or any cap would be exceeded. `postOp` accrues actual gas cost and emits `Sponsored`. Views: `quotaOf`, `txsUsedToday`, `spentToday`, `remainingToday`, `remainingGlobalToday`, `sponsorDeposit`, `policy`. |
| `DemoTarget.sol` | Minimal demo app: `increment()` counter + `tip(address,uint256)` ledger. |
| `SimpleAccount.sol` + `SimpleAccountFactory.sol` | Minimal v0.7-compatible smart account (owner ECDSA over eth-signed userOpHash) and a deterministic CREATE2 factory (`createAccount(owner, salt)` / `getAddress(owner, salt)`) deploying EIP-1167 clones. |

**Activation model** ("activate once, run gasless afterwards"): the sponsor/owner
(Account A, holds PHRS) calls `activate(user)` once per user; the sponsored user
(Account B, 0 PHRS) then runs gasless UserOps until its quota is exhausted.
Activation is separate from funding. `activated` mapping + `Activated` event
are on-chain; `validatePaymasterUserOp` reverts `NotActivated` for anyone never
activated.

EntryPoint v0.7 interfaces are vendored in `src/interfaces/IEntryPoint.sol`
(no upstream install); the ECDSA helper is vendored in `src/libs/ECDSA.sol`.
Tests use a vendored cheatcode interface (`test/Vm.sol`) + a mock EntryPoint
(`test/mocks/MockEntryPoint.sol`) — no forge-std dependency in the suite.

### One documented deviation

`validatePaymasterUserOp` returns context `abi.encode(user, target)` instead of
empty bytes. EntryPoint v0.7's `postOp` receives no userOpHash/sender, so an
empty context would make per-user accounting in `postOp` impossible. The
context is the standard attribution channel for this.

## Tests

```sh
forge test
```

Covers: not-activated revert, owner-only activate, allowlist reject (single /
batch / unknown selector / empty calldata), per-user tx quota (**3 ok, 4th
reverts `QuotaExceeded`**), per-user daily gas cap (incl. boundary), global daily
budget, daily window reset, postOp accounting (actual cost, not maxCost),
`Sponsored`/`Activated` events, validationData window, EntryPoint-only guards,
AA31 deposit check, owner-only config/withdraw, deposit accounting, factory
counterfactual addresses, account signature validation (good/bad signer),
prefund payment, and an end-to-end sponsored `increment()` (activate → sponsored
UserOp) via the mock EntryPoint.

## Policy config (reuse)

One function sets the whole policy:

```solidity
paymaster.setPolicy(dailyGasCapWei, dailyTxCap, globalDailyBudgetWei);
```

or one call for the judged demo policy:

```solidity
paymaster.setDemoPolicy(); // 3 tx/user/24h, 0.005 PHRS gas/user/day, 0.02 PHRS/day global
```

Constants: `DEMO_DAILY_GAS_CAP`, `DEMO_DAILY_TX_CAP`, `DEMO_GLOBAL_DAILY_BUDGET`.
Activation is one call per user: `paymaster.activate(user)` (owner only).
Fund with `paymaster.deposit{value: ...}()` (open to anyone); only the owner can
`withdrawTo(...)`. Allowlist targets with `setTargetAllowed` / `setTargetsAllowed`.

To reuse: deploy `QuotaPaymaster` with the EntryPoint address, your owner, and a
policy; fund the deposit; activate users; point your bundler's UserOps at it as
paymaster. No other setup is needed.

## Deploy gas (simulated, local anvil chain-id 688689)

| Tx | Gas |
|---|---:|
| Deploy `SimpleAccountFactory` | 895,497 |
| Deploy `QuotaPaymaster` | 1,660,520 |
| Deploy `DemoTarget` | 181,963 |
| `setTargetsAllowed(demo, USDC)` | 73,287 |
| `deposit` 0.02 PHRS | 54,842 |
| `activate(deployer)` | 47,285 |
| **Total** | **2,913,394** |

Total cost in simulation: 0.022643348598055909 PHRS (0.02 deposit + ~0.00264 gas
at ~0.9 gwei). Real Atlantic deploy needs ~0.023 PHRS at ~1 gwei — inside one
0.05 PHRS faucet claim. Addresses from this simulation are the *predicted*
real-Atlantic addresses (deployer nonce 0, same 6-tx sequence) — see
`deployments-atlantic.json` (status: simulated, not yet deployed).

## Deploy (Atlantic)

```sh
# needs the deployer funded with test PHRS (official faucet:
# https://port.pharos.xyz/faucet — max 0.05 PHRS per 12h)
forge script script/Deploy.s.sol --rpc-url atlantic --broadcast
# deposit size: SPONSOR_DEPOSIT_WEI env var, default 0.02 ether
```

Deploys factory + paymaster + demo target, allowlists the demo target and
official testnet USDC (`0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B`) in one tx,
funds the paymaster deposit (**0.02 PHRS** by default), activates the deployer,
and writes `deployments-atlantic.json`. The deployer key is
read from `../wallets/deployer.json` (mode 600) and never printed or logged.

Deployer: `0xB9BA1dc469024003c41518C3FcF8401dc3cDF499`
EntryPoint v0.7: `0x0000000071727De22E5E9d8BAf0edAc6f37da032`
Explorer: https://atlantic.pharosscan.xyz/
