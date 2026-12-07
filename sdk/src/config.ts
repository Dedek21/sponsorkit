/**
 * Config loader for SponsorKit.
 *
 * Addresses are never hardcoded to a deployment: the paymaster / factory /
 * demo-target addresses come from `sponsorkit.config.json` (shipped with
 * Atlantic defaults as the example, paymaster left as the zero address until
 * the contracts are deployed) or from environment variables. The only
 * hardcoded values are the public, chain-level constants for Pharos Atlantic
 * Testnet (chain ID, RPC, EntryPoint v0.7, official testnet USDC, explorer)
 * — all verifiable in the challenge research notes.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isAddress, type Address } from 'viem'

export interface SponsorKitConfig {
  /** Pharos Atlantic Testnet chain ID (688689). */
  chainId: number
  /** JSON-RPC endpoint. Default: https://atlantic.dplabs-internal.com */
  rpcUrl: string
  /** EntryPoint v0.7 — 0x0000000071727De22E5E9d8BAf0edAc6f37da032 */
  entryPoint: Address
  /** Deployed QuotaPaymaster address. Zero address = not configured yet. */
  paymaster: Address
  /** Deployed SimpleAccountFactory address. Zero address = not configured yet. */
  factory: Address
  /** Deployed DemoTarget address. Zero address = not configured yet. */
  demoTarget: Address
  /** Bundler URL (Alto). Empty = not configured. */
  bundlerUrl: string
  /** Official Atlantic testnet USDC — 0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B */
  usdc: Address
  /** Block explorer base URL. */
  explorerUrl: string
}

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address

/** Public chain-level constants for Pharos Atlantic Testnet. */
export const ATLANTIC_DEFAULTS = {
  chainId: 688689,
  rpcUrl: 'https://atlantic.dplabs-internal.com',
  entryPoint: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  usdc: '0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B',
  explorerUrl: 'https://atlantic.pharosscan.xyz',
} as const

export interface LoadConfigOptions {
  /** Explicit path to a sponsorkit.config.json. Overrides search order. */
  configPath?: string
  /** Programmatic overrides (highest precedence, after env vars). */
  overrides?: Partial<SponsorKitConfig>
}

/**
 * Load the effective config.
 *
 * Precedence (highest first): `overrides` > env vars > config file > Atlantic defaults.
 *
 * Config file search order: `opts.configPath` → `SPONSORKIT_CONFIG` env →
 * `./sponsorkit.config.json` (current working directory) → the
 * `sponsorkit.config.json` shipped next to this package.
 *
 * Env vars: SPONSORKIT_RPC_URL, SPONSORKIT_ENTRYPOINT, SPONSORKIT_PAYMASTER,
 * SPONSORKIT_FACTORY, SPONSORKIT_DEMO_TARGET, SPONSORKIT_BUNDLER_URL,
 * SPONSORKIT_USDC, SPONSORKIT_EXPLORER_URL, SPONSORKIT_CHAIN_ID.
 *
 * Throws a descriptive error on an invalid (non-address) value instead of
 * silently using it.
 */
export function loadConfig(opts: LoadConfigOptions = {}): SponsorKitConfig {
  const fileConfig = readConfigFile(opts.configPath)
  const env = process.env

  const pick = <K extends keyof SponsorKitConfig>(
    key: K,
    envVar: string | undefined,
    fallback: SponsorKitConfig[K],
  ): SponsorKitConfig[K] => {
    if (opts.overrides && opts.overrides[key] !== undefined) return opts.overrides[key] as SponsorKitConfig[K]
    if (envVar !== undefined && envVar !== '') return envVar as unknown as SponsorKitConfig[K]
    if (fileConfig && fileConfig[key] !== undefined) return fileConfig[key] as SponsorKitConfig[K]
    return fallback
  }

  const chainIdRaw = pick('chainId', env.SPONSORKIT_CHAIN_ID, ATLANTIC_DEFAULTS.chainId)
  const chainId = typeof chainIdRaw === 'number' ? chainIdRaw : Number.parseInt(String(chainIdRaw), 10)
  if (!Number.isInteger(chainId) || chainId <= 0) {
    throw new Error(`[sponsorkit] invalid chainId: ${String(chainIdRaw)} (expected a positive integer)`)
  }

  const config: SponsorKitConfig = {
    chainId,
    rpcUrl: pick('rpcUrl', env.SPONSORKIT_RPC_URL, ATLANTIC_DEFAULTS.rpcUrl),
    entryPoint: pick('entryPoint', env.SPONSORKIT_ENTRYPOINT, ATLANTIC_DEFAULTS.entryPoint),
    paymaster: pick('paymaster', env.SPONSORKIT_PAYMASTER, ZERO_ADDRESS),
    factory: pick('factory', env.SPONSORKIT_FACTORY, ZERO_ADDRESS),
    demoTarget: pick('demoTarget', env.SPONSORKIT_DEMO_TARGET, ZERO_ADDRESS),
    bundlerUrl: pick('bundlerUrl', env.SPONSORKIT_BUNDLER_URL, ''),
    usdc: pick('usdc', env.SPONSORKIT_USDC, ATLANTIC_DEFAULTS.usdc),
    explorerUrl: pick('explorerUrl', env.SPONSORKIT_EXPLORER_URL, ATLANTIC_DEFAULTS.explorerUrl),
  }

  for (const key of ['entryPoint', 'paymaster', 'factory', 'demoTarget', 'usdc'] as const) {
    if (!isAddress(config[key])) {
      throw new Error(
        `[sponsorkit] invalid ${key} address: ${String(config[key])} — set it in sponsorkit.config.json or via SPONSORKIT_${key.toUpperCase()}`,
      )
    }
  }
  return config
}

function readConfigFile(explicitPath?: string): Partial<SponsorKitConfig> | undefined {
  const candidates: string[] = []
  if (explicitPath) candidates.push(explicitPath)
  if (process.env.SPONSORKIT_CONFIG) candidates.push(process.env.SPONSORKIT_CONFIG)
  candidates.push(join(process.cwd(), 'sponsorkit.config.json'))
  // The config shipped with the package (src/.. at build time, dist/.. at runtime).
  candidates.push(join(dirname(fileURLToPath(import.meta.url)), '..', 'sponsorkit.config.json'))
  candidates.push(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'sponsorkit.config.json'))

  for (const path of candidates) {
    if (!existsSync(path)) continue
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SponsorKitConfig>
      if (parsed && typeof parsed === 'object') return parsed
    } catch (err) {
      throw new Error(`[sponsorkit] could not parse config file ${path}: ${(err as Error).message}`)
    }
  }
  return undefined
}

/** True when a real (non-zero) paymaster address is configured. */
export function isPaymasterConfigured(config: SponsorKitConfig): boolean {
  return config.paymaster.toLowerCase() !== ZERO_ADDRESS.toLowerCase()
}

/** Throws a helpful error when a live paymaster call is attempted without one. */
export function requirePaymaster(config: SponsorKitConfig): Address {
  if (!isPaymasterConfigured(config)) {
    throw new Error(
      '[sponsorkit] no paymaster address configured (still the zero address). ' +
        'Deploy the QuotaPaymaster and run `npm run sync-abi`, or set SPONSORKIT_PAYMASTER / paymaster in sponsorkit.config.json.',
    )
  }
  return config.paymaster
}

export function explorerAddressUrl(config: SponsorKitConfig, address: Address): string {
  return `${config.explorerUrl.replace(/\/$/, '')}/address/${address}`
}

export function explorerTxUrl(config: SponsorKitConfig, hash: string): string {
  return `${config.explorerUrl.replace(/\/$/, '')}/tx/${hash}`
}
