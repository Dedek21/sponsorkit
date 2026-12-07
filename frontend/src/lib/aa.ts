// SponsorKit — ERC-4337 wiring (viem + permissionless.js).
// No private keys anywhere: the owner is the user's injected EOA wallet,
// which signs UserOperations. The smart account holds 0 PHRS; gas is paid
// by the QuotaPaymaster via the bundler.
import {
  createPublicClient,
  createWalletClient,
  custom,
  formatEther,
  http,
  parseAbi,
  type Account,
  type Address,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem'
import { createSmartAccountClient } from 'permissionless'
import { toSimpleSmartAccount } from 'permissionless/accounts'
import {
  config,
  erc20Abi,
  factoryAbi,
  paymasterAbi,
  paymasterWriteAbi,
  pharosAtlantic,
  USDC_DECIMALS,
} from '../config'

export const publicClient: PublicClient = createPublicClient({
  chain: pharosAtlantic,
  transport: http(pharosAtlantic.rpcUrls.default.http[0]),
})

export const formatPhs = (wei: bigint) => `${formatEther(wei)} PHRS`
export const formatUsdc = (raw: bigint) =>
  `${(Number(raw) / 10 ** USDC_DECIMALS).toLocaleString(undefined, {
    maximumFractionDigits: 6,
  })} USDC`

// ---------------------------------------------------------------------------
// Wallet (injected EOA)
// ---------------------------------------------------------------------------

export function hasInjectedWallet(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).ethereum)
}

export async function switchToAtlantic(): Promise<void> {
  const eth = (window as any).ethereum
  if (!eth) throw new Error('No injected wallet found (e.g. MetaMask).')
  try {
    await eth.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: `0x${pharosAtlantic.id.toString(16)}` }],
    })
  } catch (err: any) {
    // 4902 = chain not added yet → add it, then the user can switch.
    if (err?.code === 4902) {
      await eth.request({
        method: 'wallet_addEthereumChain',
        params: [
          {
            chainId: `0x${pharosAtlantic.id.toString(16)}`,
            chainName: 'Pharos Atlantic Testnet',
            nativeCurrency: { name: 'Pharos', symbol: 'PHRS', decimals: 18 },
            rpcUrls: ['https://atlantic.dplabs-internal.com'],
            blockExplorerUrls: ['https://atlantic.pharosscan.xyz'],
          },
        ],
      })
    } else {
      throw err
    }
  }
}

export async function connectWallet(): Promise<{
  walletClient: OwnerWalletClient
  eoa: Address
}> {
  if (!hasInjectedWallet()) {
    throw new Error(
      'No injected wallet detected. Install MetaMask (or another injected wallet) and try again.',
    )
  }
  await switchToAtlantic()
  const provisional = createWalletClient({
    chain: pharosAtlantic,
    transport: custom((window as any).ethereum),
  })
  const [eoa] = await provisional.requestAddresses()
  if (!eoa) throw new Error('Wallet returned no address.')
  // Re-create with a concrete account so permissionless accepts it as owner.
  const walletClient = createWalletClient({
    account: eoa,
    chain: pharosAtlantic,
    transport: custom((window as any).ethereum),
  })
  return { walletClient, eoa }
}

/** WalletClient with a concrete account — what permissionless wants as owner. */
export type OwnerWalletClient = WalletClient<Transport, typeof pharosAtlantic, Account>

// ---------------------------------------------------------------------------
// Smart account + paymaster
// ---------------------------------------------------------------------------

export async function getSmartAccount(walletClient: OwnerWalletClient) {
  if (!config.deployed) throw new Error('Contracts not deployed yet.')
  const owner = walletClient.account?.address
  if (!owner) throw new Error('Connected wallet returned no address.')
  // Precompute the counterfactual address via factory.getAddress(owner, 0)
  // (salt 0 = permissionless's default index) and pass it as `address`:
  // the Atlantic RPC returns EMPTY revert data for CREATE-style eth_calls,
  // so permissionless's getSenderAddress derivation fails in the browser
  // ("Failed to get sender address"). Passing `address` skips that call
  // entirely (verified live 2026-12-08 via the public bundler test).
  const address = await publicClient.readContract({
    address: config.factoryAddress,
    abi: factoryAbi,
    functionName: 'getAddress',
    args: [owner, 0n],
  })
  return toSimpleSmartAccount({
    client: publicClient,
    owner: walletClient,
    entryPoint: { address: config.entryPoint, version: '0.7' },
    factoryAddress: config.factoryAddress,
    address,
  })
}

/**
 * Custom paymaster for our QuotaPaymaster. It takes no paymasterData —
 * validation is purely "does this sender still have daily quota".
 * Gas limits are fixed estimates; the bundler re-estimates the op itself.
 * NOTE: permissionless uses the STUB's limits for the final op, NOT the
 * estimate's — so the stub must cover the worst case. postOp needs
 * ~198,038 gas on a user's first sponsored tx (cold SSTOREs for the user +
 * global daily buckets, measured live in proof run 5); 50,000 failed every
 * new user's first op. 250,000 matches the proven proof-run value.
 */
function quotaPaymaster() {
  const paymaster = config.paymasterAddress
  const stub = {
    paymaster,
    paymasterData: '0x' as const,
    paymasterVerificationGasLimit: 100_000n,
    paymasterPostOpGasLimit: 250_000n,
  }
  return {
    getPaymasterData: async () => stub,
    getPaymasterStubData: async () => stub,
  }
}

export async function getSmartAccountClient(walletClient: OwnerWalletClient) {
  if (!config.deployed) throw new Error('Contracts not deployed yet.')
  if (!config.bundlerUrl) {
    throw new Error(
      'Bundler URL is not configured yet (BUNDLER_URL). The bundler agent is still setting up the Alto endpoint — check back once it is live.',
    )
  }
  const account = await getSmartAccount(walletClient)
  return createSmartAccountClient({
    account,
    chain: pharosAtlantic,
    bundlerTransport: http(config.bundlerUrl),
    paymaster: quotaPaymaster(),
    client: publicClient,
  })
}

export async function isSmartAccountDeployed(
  smartAccountAddress: Address,
): Promise<boolean> {
  const code = await publicClient.getCode({ address: smartAccountAddress })
  return Boolean(code && code !== '0x')
}

// ---------------------------------------------------------------------------
// Quota dashboard reads (all defensive — a missing view returns null)
// ---------------------------------------------------------------------------

export interface QuotaState {
  remainingToday: bigint | null
  spentToday: bigint | null
  /** Sponsored tx count used by this user in the current 24h window. */
  txsUsedToday: bigint | null
  /** On-chain per-user tx limit per 24h, from policy().dailyTxCap (fallback: 3). */
  dailyTxLimit: bigint | null
  sponsorDeposit: bigint | null
  /** On-chain per-user daily gas cap, from policy().dailyGasCap. */
  dailyCap: bigint | null
  /** On-chain global daily sponsor budget, from policy().globalDailyBudget. */
  globalDailyBudget: bigint | null
  /** Wei of the global daily budget still unspent today. */
  remainingGlobalToday: bigint | null
  /** Whether the paymaster registry has activated this user (owner-only activate). */
  activated: boolean | null
  owner: Address | null
  sponsoredTodayCount: number | null
  usdcBalance: bigint | null
  phrsBalance: bigint | null
  deployed: boolean
}

async function tryRead<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn()
  } catch {
    return null
  }
}

export async function readQuota(
  smartAccountAddress: Address,
): Promise<QuotaState> {
  const pm = config.paymasterAddress
  const [
    remainingToday,
    spentToday,
    txsUsedToday,
    policy,
    sponsorDeposit,
    remainingGlobalToday,
    activated,
    owner,
  ] = await Promise.all([
      tryRead(() =>
        publicClient.readContract({
          address: pm,
          abi: paymasterAbi,
          functionName: 'remainingToday',
          args: [smartAccountAddress],
        }),
      ),
      tryRead(() =>
        publicClient.readContract({
          address: pm,
          abi: paymasterAbi,
          functionName: 'spentToday',
          args: [smartAccountAddress],
        }),
      ),
      tryRead(() =>
        publicClient.readContract({
          address: pm,
          abi: paymasterAbi,
          functionName: 'txsUsedToday',
          args: [smartAccountAddress],
        }),
      ),
      // The deployed policy is ONE tuple: (dailyGasCap, dailyTxCap,
      // globalDailyBudget). There is no dailyTxLimit/dailyCap/perTxCap view
      // on-chain — those selectors revert, so they must not be called.
      tryRead(() =>
        publicClient.readContract({
          address: pm,
          abi: paymasterAbi,
          functionName: 'policy',
        }),
      ),
      tryRead(() =>
        publicClient.readContract({
          address: pm,
          abi: paymasterAbi,
          functionName: 'sponsorDeposit',
        }),
      ),
      tryRead(() =>
        publicClient.readContract({
          address: pm,
          abi: paymasterAbi,
          functionName: 'remainingGlobalToday',
        }),
      ),
      tryRead(() =>
        publicClient.readContract({
          address: pm,
          abi: paymasterAbi,
          functionName: 'activated',
          args: [smartAccountAddress],
        }),
      ),
      tryRead(() =>
        publicClient.readContract({
          address: pm,
          abi: paymasterAbi,
          functionName: 'owner',
        }),
      ),
    ])

  // Today's sponsored tx count: count Sponsored events for this user in a
  // recent window; falls back to null (UI shows the local counter instead).
  let sponsoredTodayCount: number | null = null
  try {
    const latest = await publicClient.getBlockNumber()
    const fromBlock = latest > 200_000n ? latest - 200_000n : 0n
    const logs = await publicClient.getLogs({
      address: pm,
      event: parseAbi([
        'event Sponsored(address indexed user, uint256 amount, uint256 day)',
      ])[0],
      args: { user: smartAccountAddress },
      fromBlock,
      toBlock: 'latest',
    })
    sponsoredTodayCount = logs.length
  } catch {
    sponsoredTodayCount = null
  }

  const [usdcBalance, phrsBalance, deployed] = await Promise.all([
    tryRead(() =>
      publicClient.readContract({
        address: config.usdc,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [smartAccountAddress],
      }),
    ),
    tryRead(() => publicClient.getBalance({ address: smartAccountAddress })),
    isSmartAccountDeployed(smartAccountAddress),
  ])

  return {
    remainingToday,
    spentToday,
    txsUsedToday,
    dailyTxLimit: policy ? policy[1] : null,
    sponsorDeposit,
    dailyCap: policy ? policy[0] : null,
    globalDailyBudget: policy ? policy[2] : null,
    remainingGlobalToday,
    activated,
    owner,
    sponsoredTodayCount,
    usdcBalance,
    phrsBalance,
    deployed,
  }
}

// ---------------------------------------------------------------------------
// UserOps
// ---------------------------------------------------------------------------

export interface OpResult {
  userOpHash: string
  txHash: string
  sponsored: boolean
}

/**
 * SPONSOR ACTIVATION (Account A step): the paymaster's `activate(user)` is
 * owner-only, so a fresh user CANNOT self-activate with a sponsored UserOp —
 * validatePaymasterUserOp reverts NotActivated for unactivated senders
 * (verified live 2026-12-08 via eth_call simulation as the EntryPoint).
 * The sponsor (paymaster owner, Account A) calls this once per user as a
 * normal paid tx; afterwards the user runs gasless with no gas prompt.
 * The UI only offers this button to the connected owner wallet.
 */
export async function activateAccount(
  walletClient: OwnerWalletClient,
  userAddress: Address,
): Promise<{ txHash: string }> {
  const hash = await walletClient.writeContract({
    address: config.paymasterAddress,
    abi: paymasterWriteAbi,
    functionName: 'activate',
    args: [userAddress],
  })
  const receipt = await publicClient.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') {
    throw new Error(`Activation tx ${hash} reverted on-chain (status ${receipt.status}).`)
  }
  return { txHash: hash }
}

/** Send 1 USDC from the smart account (0 PHRS) — fully sponsored. */
export async function sendUsdcGasless(
  walletClient: OwnerWalletClient,
  recipient: Address,
  amountRaw: bigint = 1_000_000n, // 1 USDC, 6 decimals
): Promise<OpResult> {
  const client = await getSmartAccountClient(walletClient)
  const userOpHash = await client.sendUserOperation({
    calls: [
      {
        to: config.usdc,
        abi: erc20Abi,
        functionName: 'transfer',
        args: [recipient, amountRaw],
      },
    ],
  })
  const receipt = await client.waitForUserOperationReceipt({ hash: userOpHash })
  return { userOpHash, txHash: receipt.receipt.transactionHash, sponsored: true }
}

/**
 * Pull a human-readable revert/denial reason out of a bundler/paymaster
 * error (viem wraps the RPC error several layers deep). Returns the raw
 * message when nothing cleaner is found — never invents a reason.
 */
export function extractRevertReason(err: unknown): string {
  const seen: string[] = []
  let cur: any = err
  for (let i = 0; i < 6 && cur; i++) {
    for (const key of ['shortMessage', 'message', 'details', 'reason']) {
      const v = cur[key]
      if (typeof v === 'string' && v.trim()) seen.push(v.trim())
    }
    cur = cur.cause ?? cur.error ?? null
  }
  // Prefer the most specific line (usually the deepest / shortest that
  // mentions a revert or quota), then fall back to the top message.
  const revertLine = seen.find((s) => /revert|quota|exceed|denied|willPay/i.test(s))
  return revertLine ?? seen[0] ?? String(err)
}

/**
 * OVER-QUOTA DENIAL DEMO: sends a UserOp whose maxFeePerGas is inflated
 * ~1000x, so the prefund the paymaster would have to cover exceeds the
 * user's remaining daily quota. The QuotaPaymaster must reject it in
 * validatePaymasterUserOp and the bundler surfaces the rejection.
 * If the paymaster is misconfigured and the op somehow succeeds, the
 * caller reports that honestly instead of faking a denial.
 */
export async function attemptOverQuota(
  walletClient: OwnerWalletClient,
  smartAccountAddress: Address,
): Promise<OpResult> {
  const client = await getSmartAccountClient(walletClient)
  const fees = await publicClient.estimateFeesPerGas()
  const inflated = (fees.maxFeePerGas ?? 1_000_000_000n) * 1000n
  const userOpHash = await client.sendUserOperation({
    calls: [
      {
        to: config.usdc,
        abi: erc20Abi,
        functionName: 'transfer',
        args: [smartAccountAddress, 0n],
      },
    ],
    maxFeePerGas: inflated,
    maxPriorityFeePerGas: inflated,
  })
  const receipt = await client.waitForUserOperationReceipt({ hash: userOpHash })
  return { userOpHash, txHash: receipt.receipt.transactionHash, sponsored: true }
}
