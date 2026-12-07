/**
 * SponsorKit — reusable ERC-4337 sponsorship toolkit for the QuotaPaymaster
 * willPay policy contract on Pharos Atlantic Testnet (chain ID 688689).
 *
 * Free testnet only. No mainnet, no real money, no private keys anywhere.
 *
 * Quick start:
 *   import { createSponsorKit } from 'sponsorkit'
 *   const kit = createSponsorKit() // sponsorkit.config.json / env vars
 *   const q = await kit.quotaOf('0x...')
 *   const verdict = await kit.preflight(userOp)
 */
export { paymasterAbi, assertPaymasterAbi, REQUIRED_PAYMASTER_ENTRIES } from './abi.js'
export {
  createSponsorKit,
  createSponsorKitClient,
  pharosAtlantic,
  type SponsorKit,
} from './client.js'
export {
  ATLANTIC_DEFAULTS,
  ZERO_ADDRESS,
  explorerAddressUrl,
  explorerTxUrl,
  isPaymasterConfigured,
  loadConfig,
  requirePaymaster,
  type LoadConfigOptions,
  type SponsorKitConfig,
} from './config.js'
export {
  extractRevert,
  mapErrorNameToVerdict,
  mapRevertDataToVerdict,
  mapSimulationErrorToVerdict,
  preflight,
  type PreflightChecks,
  type PreflightResult,
  type PreflightUserOp,
  type PreflightVerdict,
} from './preflight.js'
export {
  getQuotaSnapshot,
  isActivated,
  policy,
  quotaOf,
  remainingGlobalToday,
  remainingToday,
  sponsorDeposit,
  spentToday,
  txsUsedToday,
  type Policy,
  type QuotaSnapshot,
} from './quota.js'
export {
  buildSponsoredUserOp,
  DEFAULT_GAS_LIMITS,
  getPaymasterAndData,
  normalizeUserOp,
  packUserOp,
  userOpMaxCost,
  type BuildSponsoredUserOpInput,
  type PackedUserOperation,
  type SponsoredUserOp,
} from './userop.js'
