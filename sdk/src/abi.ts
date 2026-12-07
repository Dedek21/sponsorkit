/**
 * QuotaPaymaster ABI.
 *
 * Source of truth: `src/paymaster-abi.json`, regenerated from the real
 * compiled contract artifact by `scripts/sync-abi.mjs`
 * (`../contracts/out/QuotaPaymaster.sol/QuotaPaymaster.json`) whenever the
 * contracts are built. Until then it is the documented-interface stub
 * transcribed from `contracts/src/QuotaPaymaster.sol` — the SDK builds and
 * tests against it, and `assertPaymasterAbi()` below fails loudly if a
 * synced ABI ever drops an entry the SDK relies on.
 */
import type { Abi } from 'viem'
import abiJson from './paymaster-abi.json' with { type: 'json' }

export const paymasterAbi = abiJson as unknown as Abi

/** Functions / views / errors the SDK calls or decodes. */
export const REQUIRED_PAYMASTER_ENTRIES = [
  'quotaOf',
  'txsUsedToday',
  'txCountToday',
  'spentToday',
  'remainingToday',
  'remainingGlobalToday',
  'spentGlobalToday',
  'sponsorDeposit',
  'policy',
  'activated',
  'validatePaymasterUserOp',
  'QuotaExceeded',
  'NotActivated',
  'TargetNotAllowed',
  'DailyGasCapExceeded',
  'GlobalBudgetExceeded',
] as const

/** Throws if the loaded ABI is missing anything the SDK needs. */
export function assertPaymasterAbi(abi: Abi = paymasterAbi): void {
  const names = new Set(abi.map((e) => (e as { name?: string }).name).filter(Boolean))
  const missing = REQUIRED_PAYMASTER_ENTRIES.filter((n) => !names.has(n))
  if (missing.length > 0) {
    throw new Error(
      `[sponsorkit] paymaster ABI is missing required entries: ${missing.join(', ')}. ` +
        'Run `npm run sync-abi` to regenerate it from the compiled QuotaPaymaster artifact.',
    )
  }
}
