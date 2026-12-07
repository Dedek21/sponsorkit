import assert from 'node:assert/strict'
import test from 'node:test'
import type { PublicClient } from 'viem'
import type { SponsorKitConfig } from '../src/config.ts'
import { encodePaymasterError, preflight } from '../src/preflight.ts'
import { buildSponsoredUserOp } from '../src/userop.ts'

const PAYMASTER = '0x1111111111111111111111111111111111111111'
const SENDER = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

const config: SponsorKitConfig = {
  chainId: 688689,
  rpcUrl: 'https://atlantic.dplabs-internal.com',
  entryPoint: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  paymaster: PAYMASTER,
  factory: '0x2222222222222222222222222222222222222222',
  demoTarget: '0x3333333333333333333333333333333333333333',
  bundlerUrl: '',
  usdc: '0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B',
  explorerUrl: 'https://atlantic.pharosscan.xyz',
}

interface StubState {
  activated: boolean
  txCount: bigint
  txCap: bigint
  remainingGas: bigint
  remainingGlobal: bigint
  deposit: bigint
  /** If set, the willPay simulation throws this revert data. */
  simulationRevert?: string
}

/** A fake viem client: readContract answers from canned paymaster state. No network. */
function stubClient(state: StubState): PublicClient {
  return {
    readContract: async (args: {
      functionName: string
      account?: string
    }): Promise<unknown> => {
      switch (args.functionName) {
        case 'activated':
          return state.activated
        case 'quotaOf':
          return [1_000_000n, state.txCap, 100n, state.txCount, state.remainingGas, state.txCap - state.txCount]
        case 'remainingGlobalToday':
          return state.remainingGlobal
        case 'sponsorDeposit':
          return state.deposit
        case 'validatePaymasterUserOp': {
          // The simulation must be called with the EntryPoint as the caller.
          assert.equal(
            (args.account ?? '').toLowerCase(),
            config.entryPoint.toLowerCase(),
            'simulation must use the EntryPoint as the caller',
          )
          if (state.simulationRevert) {
            const err = new Error(`execution reverted: ${state.simulationRevert}`) as Error & {
              cause?: unknown
            }
            err.cause = { data: state.simulationRevert }
            throw err
          }
          return ['0x', 0n]
        }
        default:
          throw new Error(`unexpected readContract: ${args.functionName}`)
      }
    },
  } as unknown as PublicClient
}

const baseState: StubState = {
  activated: true,
  txCount: 1n,
  txCap: 3n,
  remainingGas: 900_000n,
  remainingGlobal: 5_000_000n,
  deposit: 10_000_000n,
}

function userOp() {
  return buildSponsoredUserOp(
    {
      sender: SENDER,
      nonce: 0n,
      callData: '0x12345678',
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 0n,
      // maxCost = (200k + 200k + 50k + 100k + 50k) * 1 = 600_000
    },
    config,
  )
}

test('preflight: activated + inside quota + clean simulation => sponsored', async () => {
  const result = await preflight(stubClient(baseState), config, userOp())
  assert.equal(result.verdict, 'sponsored')
  assert.match(result.reason, /willPay passed/)
  assert.equal(result.maxCost, 600_000n)
  assert.equal(result.checks.txsUsed, 1n)
})

test('preflight: never-activated user => would-revert before any simulation', async () => {
  const result = await preflight(stubClient({ ...baseState, activated: false }), config, userOp())
  assert.equal(result.verdict, 'would-revert')
  assert.match(result.reason, /not been activated/)
})

test('preflight: tx quota used up => quota-exceeded', async () => {
  const result = await preflight(stubClient({ ...baseState, txCount: 3n }), config, userOp())
  assert.equal(result.verdict, 'quota-exceeded')
  assert.match(result.reason, /3 of 3/)
})

test('preflight: remaining gas below maxCost => quota-exceeded', async () => {
  const result = await preflight(stubClient({ ...baseState, remainingGas: 100n }), config, userOp())
  assert.equal(result.verdict, 'quota-exceeded')
  assert.match(result.reason, /Daily gas cap/)
})

test('preflight: global budget below maxCost => quota-exceeded', async () => {
  const result = await preflight(stubClient({ ...baseState, remainingGlobal: 100n }), config, userOp())
  assert.equal(result.verdict, 'quota-exceeded')
  assert.match(result.reason, /Global daily sponsor budget/)
})

test('preflight: deposit below maxCost => would-revert (AA31)', async () => {
  const result = await preflight(stubClient({ ...baseState, deposit: 100n }), config, userOp())
  assert.equal(result.verdict, 'would-revert')
  assert.match(result.reason, /deposit/)
})

test('preflight: simulation revert QuotaExceeded => quota-exceeded', async () => {
  const revert = encodePaymasterError('QuotaExceeded', [SENDER, 3n, 3n])
  const result = await preflight(
    stubClient({ ...baseState, simulationRevert: revert }),
    config,
    userOp(),
  )
  assert.equal(result.verdict, 'quota-exceeded')
  assert.match(result.reason, /3 of 3/)
})

test('preflight: simulation revert TargetNotAllowed => would-revert', async () => {
  const revert = encodePaymasterError('TargetNotAllowed', ['0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'])
  const result = await preflight(
    stubClient({ ...baseState, simulationRevert: revert }),
    config,
    userOp(),
  )
  assert.equal(result.verdict, 'would-revert')
  assert.match(result.reason, /allowlist/)
})

test('preflight: UserOp for a different paymaster => would-revert', async () => {
  const op = userOp()
  op.paymaster = '0x9999999999999999999999999999999999999999'
  const result = await preflight(stubClient(baseState), config, op)
  assert.equal(result.verdict, 'would-revert')
  assert.match(result.reason, /does not match/)
})
