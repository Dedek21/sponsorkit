/**
 * v0.7 UserOperation assembly for the QuotaPaymaster.
 *
 * `buildSponsoredUserOp` is pure (no RPC): it takes the call a builder wants
 * sponsored and returns a viem v0.7 `UserOperation` with our paymaster set,
 * ready to hand to any ERC-4337 bundler (e.g. Alto) via
 * `eth_sendUserOperation`. Signing is the caller's job — this package never
 * holds a key.
 *
 * Also in this file:
 * - `userOpMaxCost` — the exact EntryPoint v0.7 prefund formula, which is the
 *   `maxCost` the paymaster's willPay check compares against the quotas.
 * - `packUserOp` — the packed struct encoding `validatePaymasterUserOp`
 *   expects (used by preflight's simulation call).
 * - `normalizeUserOp` — accepts a UserOp JSON in either the viem (unpacked)
 *   shape or the on-chain packed shape and returns the viem shape.
 */
import {
  concat,
  isAddress,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import type { UserOperation } from 'viem/account-abstraction'
import { requirePaymaster, type SponsorKitConfig } from './config.js'

/** A v0.7 UserOperation with our paymaster attached. */
export type SponsoredUserOp = UserOperation<'0.7'>

export interface BuildSponsoredUserOpInput {
  /** Smart-account address that sends the UserOp. */
  sender: Address
  /** Account nonce. */
  nonce: bigint
  /** The call to execute (e.g. SimpleAccount `execute(...)` calldata). */
  callData: Hex
  /** Factory for a not-yet-deployed account (counterfactual creation). */
  factory?: Address
  /** Factory init data (e.g. `createAccount` calldata). */
  factoryData?: Hex
  callGasLimit?: bigint
  verificationGasLimit?: bigint
  preVerificationGas?: bigint
  /** Gas price the UserOp offers. Required — no silent default: a wrong fee
   *  changes maxCost, which is what the quota check measures. Fetch it from
   *  the RPC (`client.getGasPrice()` / `estimateFeesPerGas()`) and pass it in. */
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
  /** Paymaster gas limits. Defaults are generous for the demo policy; the
   *  bundler may raise them, which raises maxCost — see userOpMaxCost. */
  paymasterVerificationGasLimit?: bigint
  paymasterPostOpGasLimit?: bigint
  /** Extra paymaster data. The QuotaPaymaster ignores it; default empty. */
  paymasterData?: Hex
  /** '0x' until signed. Sign with getUserOperationHash + the account owner. */
  signature?: Hex
}

/** Sensible defaults for a simple sponsored call on Atlantic. */
export const DEFAULT_GAS_LIMITS = {
  callGasLimit: 200_000n,
  verificationGasLimit: 200_000n,
  preVerificationGas: 50_000n,
  paymasterVerificationGasLimit: 100_000n,
  paymasterPostOpGasLimit: 50_000n,
} as const

export function buildSponsoredUserOp(
  input: BuildSponsoredUserOpInput,
  config: SponsorKitConfig,
): SponsoredUserOp {
  const paymaster = requirePaymaster(config)
  if (!isAddress(input.sender)) throw new Error(`[sponsorkit] invalid sender address: ${input.sender}`)
  if (input.factory !== undefined && !isAddress(input.factory)) {
    throw new Error(`[sponsorkit] invalid factory address: ${input.factory}`)
  }
  if (input.maxFeePerGas <= 0n || input.maxPriorityFeePerGas < 0n) {
    throw new Error('[sponsorkit] maxFeePerGas must be > 0 and maxPriorityFeePerGas >= 0 — fetch them from the RPC first')
  }
  if (input.maxPriorityFeePerGas > input.maxFeePerGas) {
    throw new Error('[sponsorkit] maxPriorityFeePerGas must not exceed maxFeePerGas')
  }

  return {
    sender: input.sender,
    nonce: input.nonce,
    factory: input.factory,
    factoryData: input.factoryData,
    callData: input.callData,
    callGasLimit: input.callGasLimit ?? DEFAULT_GAS_LIMITS.callGasLimit,
    verificationGasLimit: input.verificationGasLimit ?? DEFAULT_GAS_LIMITS.verificationGasLimit,
    preVerificationGas: input.preVerificationGas ?? DEFAULT_GAS_LIMITS.preVerificationGas,
    maxFeePerGas: input.maxFeePerGas,
    maxPriorityFeePerGas: input.maxPriorityFeePerGas,
    paymaster,
    paymasterVerificationGasLimit:
      input.paymasterVerificationGasLimit ?? DEFAULT_GAS_LIMITS.paymasterVerificationGasLimit,
    paymasterPostOpGasLimit:
      input.paymasterPostOpGasLimit ?? DEFAULT_GAS_LIMITS.paymasterPostOpGasLimit,
    paymasterData: input.paymasterData ?? '0x',
    signature: input.signature ?? '0x',
  }
}

/**
 * The EntryPoint v0.7 prefund formula — the `maxCost` the paymaster's
 * willPay check (`validatePaymasterUserOp`) compares against the daily gas
 * cap and the global budget. Every gas limit counts, including the
 * paymaster's own verification/postOp limits.
 */
export function userOpMaxCost(userOp: Pick<SponsoredUserOp,
  'callGasLimit' | 'verificationGasLimit' | 'preVerificationGas' |
  'maxFeePerGas' | 'paymasterVerificationGasLimit' | 'paymasterPostOpGasLimit'>): bigint {
  const gas =
    userOp.callGasLimit +
    userOp.verificationGasLimit +
    userOp.preVerificationGas +
    (userOp.paymasterVerificationGasLimit ?? 0n) +
    (userOp.paymasterPostOpGasLimit ?? 0n)
  return gas * userOp.maxFeePerGas
}

/** The packed `paymasterAndData` bytes (v0.7): paymaster ++ verificationGas (16B) ++ postOpGas (16B) ++ data. */
export function getPaymasterAndData(userOp: Pick<SponsoredUserOp,
  'paymaster' | 'paymasterVerificationGasLimit' | 'paymasterPostOpGasLimit' | 'paymasterData'>): Hex {
  if (!userOp.paymaster) return '0x'
  return concat([
    userOp.paymaster,
    toHex(userOp.paymasterVerificationGasLimit ?? 0n, { size: 16 }),
    toHex(userOp.paymasterPostOpGasLimit ?? 0n, { size: 16 }),
    userOp.paymasterData ?? '0x',
  ])
}

/** Packed v0.7 struct for `validatePaymasterUserOp` / `simulateValidation`. */
export interface PackedUserOperation {
  sender: Address
  nonce: bigint
  initCode: Hex
  callData: Hex
  accountGasLimits: Hex
  preVerificationGas: bigint
  gasFees: Hex
  paymasterAndData: Hex
  signature: Hex
}

export function packUserOp(userOp: SponsoredUserOp): PackedUserOperation {
  return {
    sender: userOp.sender,
    nonce: userOp.nonce,
    initCode:
      userOp.factory !== undefined
        ? concat([userOp.factory, userOp.factoryData ?? '0x'])
        : '0x',
    callData: userOp.callData,
    accountGasLimits: toHex((userOp.verificationGasLimit << 128n) | userOp.callGasLimit, { size: 32 }),
    preVerificationGas: userOp.preVerificationGas,
    gasFees: toHex((userOp.maxPriorityFeePerGas << 128n) | userOp.maxFeePerGas, { size: 32 }),
    paymasterAndData: getPaymasterAndData(userOp),
    signature: userOp.signature,
  }
}

const BIGINT_FIELDS = new Set([
  'nonce',
  'callGasLimit',
  'verificationGasLimit',
  'preVerificationGas',
  'maxFeePerGas',
  'maxPriorityFeePerGas',
  'paymasterVerificationGasLimit',
  'paymasterPostOpGasLimit',
])

function toBigint(value: unknown, field: string): bigint {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value)
  if (typeof value === 'string' && /^0x[0-9a-fA-F]+$/.test(value)) return BigInt(value)
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value)
  throw new Error(`[sponsorkit] UserOp field ${field} is not a valid integer: ${String(value)}`)
}

/**
 * Accept a UserOp JSON in either shape and return the viem v0.7 shape:
 * - Unpacked (viem / bundler `eth_sendUserOperation`): sender, nonce,
 *   callData, callGasLimit, verificationGasLimit, ..., paymaster, ...
 * - Packed (on-chain struct / EntryPoint logs): accountGasLimits,
 *   gasFees, paymasterAndData, initCode.
 * Hex strings and decimal strings are converted to bigint where needed.
 */
export function normalizeUserOp(raw: Record<string, unknown>): SponsoredUserOp {
  if (!raw || typeof raw !== 'object') throw new Error('[sponsorkit] UserOp JSON must be an object')
  const get = (field: string): unknown => raw[field]

  let callGasLimit: bigint
  let verificationGasLimit: bigint
  let maxFeePerGas: bigint
  let maxPriorityFeePerGas: bigint
  if (get('accountGasLimits') !== undefined) {
    const packed = toBigint(get('accountGasLimits'), 'accountGasLimits')
    verificationGasLimit = packed >> 128n
    callGasLimit = packed & ((1n << 128n) - 1n)
  } else {
    if (get('callGasLimit') === undefined || get('verificationGasLimit') === undefined) {
      throw new Error('[sponsorkit] UserOp is missing callGasLimit / verificationGasLimit (or packed accountGasLimits)')
    }
    callGasLimit = toBigint(get('callGasLimit'), 'callGasLimit')
    verificationGasLimit = toBigint(get('verificationGasLimit'), 'verificationGasLimit')
  }
  if (get('gasFees') !== undefined) {
    const packed = toBigint(get('gasFees'), 'gasFees')
    maxPriorityFeePerGas = packed >> 128n
    maxFeePerGas = packed & ((1n << 128n) - 1n)
  } else {
    if (get('maxFeePerGas') === undefined || get('maxPriorityFeePerGas') === undefined) {
      throw new Error('[sponsorkit] UserOp is missing maxFeePerGas / maxPriorityFeePerGas (or packed gasFees)')
    }
    maxFeePerGas = toBigint(get('maxFeePerGas'), 'maxFeePerGas')
    maxPriorityFeePerGas = toBigint(get('maxPriorityFeePerGas'), 'maxPriorityFeePerGas')
  }

  let paymaster: Address | undefined
  let paymasterVerificationGasLimit: bigint | undefined
  let paymasterPostOpGasLimit: bigint | undefined
  let paymasterData: Hex | undefined
  if (typeof get('paymasterAndData') === 'string' && (get('paymasterAndData') as string).length > 2) {
    const pad = (get('paymasterAndData') as string).slice(2)
    if (pad.length < 40 + 32 + 32) {
      throw new Error('[sponsorkit] paymasterAndData is too short to unpack (need paymaster + 2x uint128)')
    }
    paymaster = `0x${pad.slice(0, 40)}` as Address
    paymasterVerificationGasLimit = BigInt(`0x${pad.slice(40, 72)}`)
    paymasterPostOpGasLimit = BigInt(`0x${pad.slice(72, 104)}`)
    paymasterData = `0x${pad.slice(104)}` as Hex
  } else {
    if (typeof get('paymaster') === 'string') paymaster = get('paymaster') as Address
    if (get('paymasterVerificationGasLimit') !== undefined) {
      paymasterVerificationGasLimit = toBigint(get('paymasterVerificationGasLimit'), 'paymasterVerificationGasLimit')
    }
    if (get('paymasterPostOpGasLimit') !== undefined) {
      paymasterPostOpGasLimit = toBigint(get('paymasterPostOpGasLimit'), 'paymasterPostOpGasLimit')
    }
    if (typeof get('paymasterData') === 'string') paymasterData = get('paymasterData') as Hex
  }

  let factory: Address | undefined
  let factoryData: Hex | undefined
  if (typeof get('initCode') === 'string' && (get('initCode') as string).length > 2) {
    const init = (get('initCode') as string).slice(2)
    factory = `0x${init.slice(0, 40)}` as Address
    factoryData = `0x${init.slice(40)}` as Hex
  } else {
    if (typeof get('factory') === 'string') factory = get('factory') as Address
    if (typeof get('factoryData') === 'string') factoryData = get('factoryData') as Hex
  }

  const sender = get('sender')
  if (typeof sender !== 'string' || !isAddress(sender)) {
    throw new Error(`[sponsorkit] UserOp has no valid sender address: ${String(sender)}`)
  }
  const callData = get('callData')
  if (typeof callData !== 'string' || !callData.startsWith('0x')) {
    throw new Error('[sponsorkit] UserOp has no callData')
  }
  if (get('nonce') === undefined) throw new Error('[sponsorkit] UserOp is missing nonce')

  return {
    sender: sender as Address,
    nonce: toBigint(get('nonce'), 'nonce'),
    factory,
    factoryData,
    callData: callData as Hex,
    callGasLimit,
    verificationGasLimit,
    preVerificationGas: toBigint(get('preVerificationGas') ?? 0n, 'preVerificationGas'),
    maxFeePerGas,
    maxPriorityFeePerGas,
    paymaster,
    paymasterVerificationGasLimit,
    paymasterPostOpGasLimit,
    paymasterData,
    signature: (typeof get('signature') === 'string' ? (get('signature') as Hex) : '0x'),
  }
}

export { BIGINT_FIELDS }
