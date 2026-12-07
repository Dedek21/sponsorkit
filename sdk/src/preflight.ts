/**
 * Preflight — simulate the QuotaPaymaster's willPay decision WITHOUT
 * sending a transaction (Track 2's idea, as a reusable helper).
 *
 * How it works:
 * 1. Cheap on-chain reads first: activation, quota snapshot, global budget,
 *    EntryPoint deposit. Most denials are decided here, with exact numbers.
 * 2. Then the real willPay simulation: an `eth_call` to
 *    `validatePaymasterUserOp(packedUserOp, userOpHash, maxCost)` with the
 *    EntryPoint as the simulated caller (`account: entryPoint`). The
 *    paymaster's `onlyEntryPoint` guard is satisfied in simulation, so the
 *    call runs the exact same checks the bundler would hit — and its revert
 *    (if any) is the paymaster's own custom error, decoded below.
 *
 * Verdicts:
 * - `sponsored` — the paymaster would pay for this UserOp.
 * - `quota-exceeded` — a quota/budget cap blocks it (fix: wait for the daily
 *   window to roll, or ask the sponsor to raise the cap).
 * - `would-revert` — anything else (not activated, target not allowlisted,
 *   unknown selector, paymaster deposit too low, ...).
 *
 * Nothing here sends a transaction or changes state. `eth_call` with a
 * `from` override is a local simulation only.
 */
import {
  decodeErrorResult,
  encodeErrorResult,
  getAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { getUserOperationHash } from 'viem/account-abstraction'
import { paymasterAbi } from './abi.js'
import { requirePaymaster, type SponsorKitConfig } from './config.js'
import { isActivated, quotaOf, remainingGlobalToday, sponsorDeposit } from './quota.js'
import { packUserOp, userOpMaxCost, type SponsoredUserOp } from './userop.js'

export type PreflightVerdict = 'sponsored' | 'would-revert' | 'quota-exceeded'

export interface PreflightChecks {
  activated: boolean
  paymasterMatches: boolean
  txsUsed: bigint
  txCap: bigint
  remainingGas: bigint
  remainingGlobal: bigint
  deposit: bigint
  maxCost: bigint
}

export interface PreflightResult {
  verdict: PreflightVerdict
  /** Human-readable reason, safe to show to a user. */
  reason: string
  userOpHash: Hex
  maxCost: bigint
  checks: PreflightChecks
}

export type PreflightUserOp = SponsoredUserOp

// ---------------------------------------------------------------------------
// Pure verdict mapping (unit-tested, no RPC)
// ---------------------------------------------------------------------------

/** Map a decoded paymaster custom error to a verdict + human reason. */
export function mapErrorNameToVerdict(
  errorName: string,
  args: readonly unknown[] = [],
): { verdict: PreflightVerdict; reason: string } {
  switch (errorName) {
    case 'QuotaExceeded': {
      const [, txsUsed, cap] = args as [unknown, bigint, bigint]
      return {
        verdict: 'quota-exceeded',
        reason: `Daily tx quota exhausted: user already ran ${txsUsed} of ${cap} sponsored txs today. Wait for the daily window to roll over.`,
      }
    }
    case 'DailyGasCapExceeded': {
      const [, spent, maxCost, cap] = args as [unknown, bigint, bigint, bigint]
      return {
        verdict: 'quota-exceeded',
        reason: `Daily gas cap would be exceeded: user spent ${spent} wei, this UserOp costs up to ${maxCost} wei, cap is ${cap} wei.`,
      }
    }
    case 'GlobalBudgetExceeded': {
      const [, maxCost, budget] = args as [unknown, bigint, bigint]
      return {
        verdict: 'quota-exceeded',
        reason: `Global daily sponsor budget would be exceeded: sponsor spent ${String(args[0])} wei, this UserOp costs up to ${maxCost} wei, budget is ${budget} wei.`,
      }
    }
    case 'NotActivated':
      return {
        verdict: 'would-revert',
        reason: `User ${String(args[0] ?? '')} has not been activated by the sponsor. The sponsor must call activate(user) once first.`,
      }
    case 'TargetNotAllowed':
      return {
        verdict: 'would-revert',
        reason: `Call target ${String(args[0] ?? '')} is not on the paymaster allowlist. The sponsor must allowlist it first.`,
      }
    case 'UnknownCallSelector':
      return {
        verdict: 'would-revert',
        reason: `Account callData uses an unknown selector (${String(args[0] ?? '')}); the paymaster only understands execute / executeBatch, so it cannot prove the target is allowed.`,
      }
    case 'MalformedCallData':
      return {
        verdict: 'would-revert',
        reason: 'Account callData is malformed (too short to decode a target).',
      }
    case 'NotEntryPoint':
      return {
        verdict: 'would-revert',
        reason: 'Paymaster rejected the simulation caller (NotEntryPoint) — the preflight simulation is misconfigured, not the UserOp. Report this as a bug.',
      }
    default:
      return {
        verdict: 'would-revert',
        reason: `Paymaster reverted with ${errorName}${args.length ? ` (${args.map(String).join(', ')})` : ''}.`,
      }
  }
}

/** Decode raw revert data (0x...) against the paymaster ABI and map it. */
export function mapRevertDataToVerdict(data: Hex): { verdict: PreflightVerdict; reason: string } {
  try {
    const decoded = decodeErrorResult({ abi: paymasterAbi, data })
    return mapErrorNameToVerdict(decoded.errorName, (decoded.args ?? []) as readonly unknown[])
  } catch {
    return {
      verdict: 'would-revert',
      reason: `Paymaster reverted with undecodable data ${data}.`,
    }
  }
}

/**
 * Pull a decoded revert out of whatever error shape viem throws.
 * viem's readContract throws ContractFunctionExecutionError, whose `cause`
 * is a ContractFunctionRevertedError carrying `errorName`/`args`/`data`
 * when the revert matches the ABI — but the shape varies by viem version,
 * so walk the cause chain and fall back to hex found in the message.
 */
export function extractRevert(error: unknown): {
  errorName?: string
  args?: readonly unknown[]
  data?: Hex
  message: string
} {
  const message = error instanceof Error ? error.message : String(error)
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const obj = current as Record<string, unknown>
    if (typeof obj.errorName === 'string') {
      return {
        errorName: obj.errorName,
        args: Array.isArray(obj.args) ? (obj.args as readonly unknown[]) : [],
        data: typeof obj.data === 'string' ? (obj.data as Hex) : undefined,
        message,
      }
    }
    if (typeof obj.data === 'string' && (obj.data as string).startsWith('0x')) {
      return { data: obj.data as Hex, message }
    }
    current = obj.cause
  }
  // Last resort: a hex revert payload embedded in the message text.
  const hexMatch = message.match(/0x[0-9a-fA-F]{8}[0-9a-fA-F]*/)
  if (hexMatch) return { data: hexMatch[0] as Hex, message }
  return { message }
}

/** Map any thrown simulation error to a verdict + reason (pure, tested). */
export function mapSimulationErrorToVerdict(error: unknown): {
  verdict: PreflightVerdict
  reason: string
} {
  const extracted = extractRevert(error)
  if (extracted.errorName) {
    return mapErrorNameToVerdict(extracted.errorName, extracted.args ?? [])
  }
  if (extracted.data) {
    return mapRevertDataToVerdict(extracted.data)
  }
  // viem wraps string reverts as "Error: <reason>" inside the message.
  const stringReason = extracted.message.match(/reverted with reason string '([^']+)'/)
  if (stringReason) {
    return { verdict: 'would-revert', reason: `Paymaster reverted: ${stringReason[1]}` }
  }
  return {
    verdict: 'would-revert',
    reason: `Simulation failed with an unrecognised error: ${extracted.message.slice(0, 300)}`,
  }
}

// ---------------------------------------------------------------------------
// Live preflight
// ---------------------------------------------------------------------------

export async function preflight(
  client: PublicClient,
  config: SponsorKitConfig,
  userOp: PreflightUserOp,
): Promise<PreflightResult> {
  const paymaster = requirePaymaster(config)
  const maxCost = userOpMaxCost(userOp)
  const userOpHash = getUserOperationHash({
    chainId: config.chainId,
    entryPointAddress: config.entryPoint,
    entryPointVersion: '0.7',
    userOperation: userOp,
  })

  const paymasterMatches =
    userOp.paymaster === undefined ||
    getAddress(userOp.paymaster) === getAddress(paymaster)

  // Cheap reads first — most denials are decided here, with exact numbers.
  const [activated, q, remainingGlobal, deposit] = await Promise.all([
    isActivated(client, config, userOp.sender),
    quotaOf(client, config, userOp.sender),
    remainingGlobalToday(client, config),
    sponsorDeposit(client, config),
  ])

  const checks: PreflightChecks = {
    activated,
    paymasterMatches,
    txsUsed: q.txCount,
    txCap: q.txCap,
    remainingGas: q.remainingGas,
    remainingGlobal,
    deposit,
    maxCost,
  }
  const base = { userOpHash, maxCost, checks }

  if (!paymasterMatches) {
    return {
      ...base,
      verdict: 'would-revert',
      reason: `UserOp paymaster ${userOp.paymaster} does not match the configured QuotaPaymaster ${paymaster}.`,
    }
  }
  if (!activated) {
    return {
      ...base,
      verdict: 'would-revert',
      reason: `User ${userOp.sender} has not been activated by the sponsor. The sponsor must call activate(user) once first.`,
    }
  }
  if (q.txCount >= q.txCap) {
    return {
      ...base,
      verdict: 'quota-exceeded',
      reason: `Daily tx quota exhausted: user already ran ${q.txCount} of ${q.txCap} sponsored txs today. Wait for the daily window to roll over.`,
    }
  }
  if (q.remainingGas < maxCost) {
    return {
      ...base,
      verdict: 'quota-exceeded',
      reason: `Daily gas cap would be exceeded: ${q.remainingGas} wei remaining, this UserOp costs up to ${maxCost} wei. Lower the gas limits/fees or wait for the daily window.`,
    }
  }
  if (remainingGlobal < maxCost) {
    return {
      ...base,
      verdict: 'quota-exceeded',
      reason: `Global daily sponsor budget would be exceeded: ${remainingGlobal} wei remaining, this UserOp costs up to ${maxCost} wei.`,
    }
  }
  if (deposit < maxCost) {
    return {
      ...base,
      verdict: 'would-revert',
      reason: `Paymaster EntryPoint deposit (${deposit} wei) is below this UserOp's max cost (${maxCost} wei) — the sponsor must top up the deposit (AA31).`,
    }
  }

  // Full willPay simulation: the exact check the bundler would hit.
  try {
    await client.readContract({
      address: paymaster,
      abi: paymasterAbi,
      functionName: 'validatePaymasterUserOp',
      args: [packUserOp(userOp), userOpHash, maxCost],
      account: config.entryPoint,
    })
  } catch (err) {
    const mapped = mapSimulationErrorToVerdict(err)
    return { ...base, verdict: mapped.verdict, reason: mapped.reason }
  }

  return {
    ...base,
    verdict: 'sponsored',
    reason: `willPay passed: user is activated, ${q.txCap - q.txCount} of ${q.txCap} daily txs remaining, max cost ${maxCost} wei within the remaining gas quota (${q.remainingGas} wei).`,
  }
}

/** Helper for tests: encode a paymaster custom error the way the chain would. */
export function encodePaymasterError(errorName: string, args: readonly unknown[]): Hex {
  return encodeErrorResult({ abi: paymasterAbi, errorName, args: args as never }) as Hex
}
