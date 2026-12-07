// SponsorKit — single source of configuration.
// Addresses come from src/generated-config.json, which `npm run build`
// regenerates from ../contracts/deployments-atlantic.json (see
// scripts/sync-config.mjs). Until the contracts agent deploys, every
// contract address is the zero address and `deployed` is false — the UI
// then shows an honest "contracts not deployed yet" state, never fake data.
// Env overrides (Vite): VITE_PAYMASTER_ADDRESS, VITE_FACTORY_ADDRESS,
// VITE_DEMO_TARGET_ADDRESS, VITE_BUNDLER_URL.
// Proof hashes come from src/generated-proof.json, regenerated from
// ../proof/proof-hashes.json by the same script.
import { defineChain } from 'viem'
import generated from './generated-config.json'
import generatedProof from './generated-proof.json'

export const pharosAtlantic = defineChain({
  id: 688689,
  name: 'Pharos Atlantic Testnet',
  nativeCurrency: { name: 'Pharos', symbol: 'PHRS', decimals: 18 },
  rpcUrls: {
    default: { http: ['https://atlantic.dplabs-internal.com'] },
  },
  blockExplorers: {
    default: { name: 'PharosScan', url: 'https://atlantic.pharosscan.xyz' },
  },
  testnet: true,
})

export const ENTRYPOINT_V07 = '0x0000000071727De22E5E9d8BAf0edAc6f37da032' as const
export const USDC_ADDRESS = '0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B' as const // official testnet USDC, 6 decimals
export const USDC_DECIMALS = 6

const ZERO = '0x0000000000000000000000000000000000000000' as const

function envAddr(name: string): `0x${string}` | undefined {
  const v = (import.meta.env as Record<string, string | undefined>)[name]
  return v && v.startsWith('0x') ? (v as `0x${string}`) : undefined
}

export const config = {
  /** True only once the contracts agent has deployed and sync-config ran. */
  deployed:
    generated.deployed &&
    generated.paymaster !== ZERO &&
    generated.simpleAccountFactory !== ZERO,
  paymasterAddress:
    envAddr('VITE_PAYMASTER_ADDRESS') ?? (generated.paymaster as `0x${string}`),
  factoryAddress:
    envAddr('VITE_FACTORY_ADDRESS') ?? (generated.simpleAccountFactory as `0x${string}`),
  /** Default recipient for the "Send 1 USDC gaslessly" demo. */
  demoTargetAddress:
    envAddr('VITE_DEMO_TARGET_ADDRESS') ?? (generated.demoTarget as `0x${string}`),
  bundlerUrl:
    (import.meta.env.VITE_BUNDLER_URL as string | undefined) || generated.bundlerUrl || '',
  entryPoint: (generated.entryPoint as `0x${string}`) || ENTRYPOINT_V07,
  usdc: USDC_ADDRESS,
}

export const explorerTx = (hash: string) =>
  `https://atlantic.pharosscan.xyz/tx/${hash}`
export const explorerAddress = (addr: string) =>
  `https://atlantic.pharosscan.xyz/address/${addr}`

/** Track 1 boundary: max sponsored tx per user per 24h (on-chain quota). */
export const DAILY_TX_LIMIT_FALLBACK = 3

/** Live proof hashes (SUBMISSION_PROOF.md set). Empty = proof packager hasn't produced them yet. */
export const proof = {
  ready: generatedProof.ready as boolean,
  accountB: generatedProof.accountB as string,
  accountAActivationTx: generatedProof.accountAActivationTx as string,
  accountBControlTx: generatedProof.accountBControlTx as string,
  accountBSponsoredTxs: generatedProof.accountBSponsoredTxs as string[],
  fourthAttemptDenialTx: generatedProof.fourthAttemptDenialTx as string,
  fourthAttemptDenialReason: generatedProof.fourthAttemptDenialReason as string,
}

/**
 * QuotaPaymaster read ABI — names MUST match the deployed contract
 * (verified live 2026-12-08: policy()/quotaOf()/activated() exist;
 * dailyTxLimit/dailyCap/perTxCap do NOT exist on-chain and revert).
 * The dashboard reads each call defensively — if a view is missing, that
 * tile shows "n/a" instead of a made-up number. Keep this ABI in sync
 * with the deployed willPay policy contract.
 */
export const paymasterAbi = [
  {
    type: 'function',
    name: 'policy',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { name: 'dailyGasCap', type: 'uint256' },
      { name: 'dailyTxCap', type: 'uint256' },
      { name: 'globalDailyBudget', type: 'uint256' },
    ],
  },
  {
    type: 'function',
    name: 'quotaOf',
    stateMutability: 'view',
    inputs: [{ name: 'user', type: 'address' }],
    outputs: [
      { name: 'gasCap', type: 'uint256' },
      { name: 'txCap', type: 'uint256' },
      { name: 'spent', type: 'uint256' },
      { name: 'txCount', type: 'uint256' },
      { name: 'remainingGas', type: 'uint256' },
      { name: 'remainingTx', type: 'uint256' },
    ],
  },
  {
    type: 'function',
    name: 'activated',
    stateMutability: 'view',
    inputs: [{ name: 'user', type: 'address' }],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'remainingGlobalToday',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'spentGlobalToday',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'remainingToday',
    stateMutability: 'view',
    inputs: [{ name: 'user', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'spentToday',
    stateMutability: 'view',
    inputs: [{ name: 'user', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'txsUsedToday',
    stateMutability: 'view',
    inputs: [{ name: 'user', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'sponsorDeposit',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'owner',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    type: 'event',
    name: 'Sponsored',
    inputs: [
      { name: 'user', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'day', type: 'uint256', indexed: false },
    ],
  },
] as const

/** Owner-only activation call — a normal (paid) tx by the sponsor, NOT a UserOp. */
export const paymasterWriteAbi = [
  {
    type: 'function',
    name: 'activate',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'user', type: 'address' }],
    outputs: [],
  },
] as const

/**
 * SimpleAccountFactory counterfactual address — `getAddress(owner, salt)`.
 * Used to precompute a fresh user's smart-account address: the Atlantic RPC
 * returns EMPTY revert data for CREATE-style eth_calls, so permissionless
 * cannot derive the address via getSenderAddress in the browser. Salt is
 * 0, matching permissionless's `toSimpleSmartAccount` default index.
 */
export const factoryAbi = [
  {
    type: 'function',
    name: 'getAddress',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'salt', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'address' }],
  },
] as const

export const erc20Abi = [
  {
    type: 'function',
    name: 'transfer',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const
