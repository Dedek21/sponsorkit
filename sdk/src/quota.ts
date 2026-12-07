/**
 * Quota reads against the QuotaPaymaster.
 *
 * Every function here is a read-only `eth_call` — no transaction, no gas, no
 * signature. They read the on-chain willPay policy state: per-user daily
 * caps, usage today, the global sponsor budget, and the EntryPoint deposit
 * that actually pays for sponsored UserOps.
 */
import type { Address, PublicClient } from 'viem'
import { paymasterAbi } from './abi.js'
import { requirePaymaster, type SponsorKitConfig } from './config.js'

export interface Policy {
  /** Wei of gas a single user may burn per day. */
  dailyGasCap: bigint
  /** UserOps a single user may run per day (demo policy: 3). */
  dailyTxCap: bigint
  /** Wei of gas the sponsor pays per day, all users. */
  globalDailyBudget: bigint
}

export interface QuotaSnapshot {
  user: Address
  /** True when the sponsor has activated this user (one-time activation). */
  activated: boolean
  /** Policy caps. */
  gasCap: bigint
  txCap: bigint
  /** Used today (resets at the UTC day boundary, block.timestamp / 1 days). */
  spent: bigint
  txCount: bigint
  /** Remaining today. */
  remainingGas: bigint
  remainingTx: bigint
  /** Wei of global daily sponsor budget still available today. */
  remainingGlobal: bigint
  /** EntryPoint deposit backing sponsorship (wei). */
  deposit: bigint
}

async function read<T>(
  client: PublicClient,
  config: SponsorKitConfig,
  functionName: string,
  args: unknown[] = [],
): Promise<T> {
  const paymaster = requirePaymaster(config)
  return client.readContract({
    address: paymaster,
    abi: paymasterAbi,
    functionName,
    args,
  }) as Promise<T>
}

/** The paymaster's policy: daily gas cap, daily tx cap, global daily budget. */
export async function policy(client: PublicClient, config: SponsorKitConfig): Promise<Policy> {
  const [dailyGasCap, dailyTxCap, globalDailyBudget] = await read<readonly [bigint, bigint, bigint]>(
    client,
    config,
    'policy',
  )
  return { dailyGasCap, dailyTxCap, globalDailyBudget }
}

/** Full quota snapshot for a user: caps, used today, remaining, activation. */
export async function quotaOf(
  client: PublicClient,
  config: SponsorKitConfig,
  user: Address,
): Promise<{ gasCap: bigint; txCap: bigint; spent: bigint; txCount: bigint; remainingGas: bigint; remainingTx: bigint }> {
  const [gasCap, txCap, spent, txCount, remainingGas, remainingTx] = await read<
    readonly [bigint, bigint, bigint, bigint, bigint, bigint]
  >(client, config, 'quotaOf', [user])
  return { gasCap, txCap, spent, txCount, remainingGas, remainingTx }
}

/** Wei of daily gas quota the user still has today. */
export async function remainingToday(
  client: PublicClient,
  config: SponsorKitConfig,
  user: Address,
): Promise<bigint> {
  return read<bigint>(client, config, 'remainingToday', [user])
}

/** Sponsored txs the user has already used today (headline quota counter). */
export async function txsUsedToday(
  client: PublicClient,
  config: SponsorKitConfig,
  user: Address,
): Promise<bigint> {
  return read<bigint>(client, config, 'txsUsedToday', [user])
}

/** Wei of gas the user has burned today. */
export async function spentToday(
  client: PublicClient,
  config: SponsorKitConfig,
  user: Address,
): Promise<bigint> {
  return read<bigint>(client, config, 'spentToday', [user])
}

/** Wei of global daily sponsor budget still available today. */
export async function remainingGlobalToday(client: PublicClient, config: SponsorKitConfig): Promise<bigint> {
  return read<bigint>(client, config, 'remainingGlobalToday')
}

/** EntryPoint deposit backing sponsorship (wei). This is what pays for UserOps. */
export async function sponsorDeposit(client: PublicClient, config: SponsorKitConfig): Promise<bigint> {
  return read<bigint>(client, config, 'sponsorDeposit')
}

/** True when the sponsor has activated this user. */
export async function isActivated(
  client: PublicClient,
  config: SponsorKitConfig,
  user: Address,
): Promise<boolean> {
  return read<boolean>(client, config, 'activated', [user])
}

/** Everything a dashboard needs for one user, in one call site. */
export async function getQuotaSnapshot(
  client: PublicClient,
  config: SponsorKitConfig,
  user: Address,
): Promise<QuotaSnapshot> {
  const [q, activated, remainingGlobal, deposit] = await Promise.all([
    quotaOf(client, config, user),
    isActivated(client, config, user),
    remainingGlobalToday(client, config),
    sponsorDeposit(client, config),
  ])
  return { user, activated, ...q, remainingGlobal, deposit }
}
