/**
 * viem client + the ergonomic `createSponsorKit()` factory.
 *
 * The factory binds the quota reads, preflight and UserOp builder to one
 * loaded config so a builder can go from zero to a quota check in a few lines:
 *
 *   import { createSponsorKit } from 'sponsorkit'
 *   const kit = createSponsorKit() // reads sponsorkit.config.json / env
 *   const q = await kit.quotaOf('0x...')
 */
import { createPublicClient, defineChain, http, type Address, type Chain, type PublicClient } from 'viem'
import { ATLANTIC_DEFAULTS, loadConfig, type LoadConfigOptions, type SponsorKitConfig } from './config.js'
import { preflight, type PreflightResult, type PreflightUserOp } from './preflight.js'
import {
  getQuotaSnapshot,
  policy,
  remainingToday,
  sponsorDeposit,
  txsUsedToday,
  type Policy,
  type QuotaSnapshot,
} from './quota.js'
import { buildSponsoredUserOp, type BuildSponsoredUserOpInput, type SponsoredUserOp } from './userop.js'

export const pharosAtlantic: Chain = defineChain({
  id: ATLANTIC_DEFAULTS.chainId,
  name: 'Pharos Atlantic Testnet',
  nativeCurrency: { name: 'PHRS', symbol: 'PHRS', decimals: 18 },
  rpcUrls: {
    default: { http: [ATLANTIC_DEFAULTS.rpcUrl] },
    public: { http: [ATLANTIC_DEFAULTS.rpcUrl] },
  },
  blockExplorers: {
    default: { name: 'PharosScan Atlantic', url: ATLANTIC_DEFAULTS.explorerUrl },
  },
  testnet: true,
})

/** A read-only viem public client pointed at the configured Atlantic RPC. */
export function createSponsorKitClient(config: SponsorKitConfig): PublicClient {
  const chain = config.rpcUrl === ATLANTIC_DEFAULTS.rpcUrl
    ? pharosAtlantic
    : defineChain({
        ...pharosAtlantic,
        rpcUrls: { default: { http: [config.rpcUrl] }, public: { http: [config.rpcUrl] } },
      })
  return createPublicClient({ chain, transport: http(config.rpcUrl) })
}

export interface SponsorKit {
  config: SponsorKitConfig
  client: PublicClient
  /** Full quota snapshot for a user (caps, used, remaining, activation). */
  quotaOf: (user: Address) => Promise<QuotaSnapshot>
  /** Wei of daily gas quota the user still has today. */
  remainingToday: (user: Address) => Promise<bigint>
  /** Sponsored txs the user has already used today. */
  txsUsedToday: (user: Address) => Promise<bigint>
  /** EntryPoint deposit backing sponsorship (wei). */
  sponsorDeposit: () => Promise<bigint>
  /** The paymaster's policy (daily gas cap, daily tx cap, global daily budget). */
  policy: () => Promise<Policy>
  /** Simulate the willPay decision for a UserOp without sending a tx. */
  preflight: (userOp: PreflightUserOp) => Promise<PreflightResult>
  /** Assemble a v0.7 UserOp with this paymaster set, ready for a bundler. */
  buildSponsoredUserOp: (input: BuildSponsoredUserOpInput) => SponsoredUserOp
}

export function createSponsorKit(opts: LoadConfigOptions = {}): SponsorKit {
  const config = loadConfig(opts)
  const client = createSponsorKitClient(config)
  return {
    config,
    client,
    quotaOf: (user) => getQuotaSnapshot(client, config, user),
    remainingToday: (user) => remainingToday(client, config, user),
    txsUsedToday: (user) => txsUsedToday(client, config, user),
    sponsorDeposit: () => sponsorDeposit(client, config),
    policy: () => policy(client, config),
    preflight: (userOp) => preflight(client, config, userOp),
    buildSponsoredUserOp: (input) => buildSponsoredUserOp(input, config),
  }
}
