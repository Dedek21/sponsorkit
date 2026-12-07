import assert from 'node:assert/strict'
import test from 'node:test'
import type { SponsorKitConfig } from '../src/config.ts'
import {
  buildSponsoredUserOp,
  getPaymasterAndData,
  normalizeUserOp,
  packUserOp,
  type SponsoredUserOp,
} from '../src/userop.ts'

const PAYMASTER = '0x1111111111111111111111111111111111111111'
const SENDER = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const FACTORY = '0x2222222222222222222222222222222222222222'

const config: SponsorKitConfig = {
  chainId: 688689,
  rpcUrl: 'https://atlantic.dplabs-internal.com',
  entryPoint: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  paymaster: PAYMASTER,
  factory: FACTORY,
  demoTarget: '0x3333333333333333333333333333333333333333',
  bundlerUrl: '',
  usdc: '0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B',
  explorerUrl: 'https://atlantic.pharosscan.xyz',
}

const input = {
  sender: SENDER,
  nonce: 0n,
  callData: '0x12345678',
  maxFeePerGas: 10n,
  maxPriorityFeePerGas: 1n,
}

test('buildSponsoredUserOp sets the paymaster and keeps the call intact', () => {
  const userOp = buildSponsoredUserOp(input, config)
  assert.equal(userOp.paymaster, PAYMASTER)
  assert.equal(userOp.sender, SENDER)
  assert.equal(userOp.callData, '0x12345678')
  assert.equal(userOp.nonce, 0n)
  assert.equal(userOp.maxFeePerGas, 10n)
  assert.equal(userOp.paymasterData, '0x')
  assert.equal(userOp.signature, '0x')
})

test('buildSponsoredUserOp applies the documented gas defaults', () => {
  const userOp = buildSponsoredUserOp(input, config)
  assert.equal(userOp.callGasLimit, 200_000n)
  assert.equal(userOp.verificationGasLimit, 200_000n)
  assert.equal(userOp.preVerificationGas, 50_000n)
  assert.equal(userOp.paymasterVerificationGasLimit, 100_000n)
  assert.equal(userOp.paymasterPostOpGasLimit, 50_000n)
})

test('buildSponsoredUserOp honours explicit gas limits and factory fields', () => {
  const userOp = buildSponsoredUserOp(
    { ...input, factory: FACTORY, factoryData: '0xabcdef', callGasLimit: 55_000n },
    config,
  )
  assert.equal(userOp.factory, FACTORY)
  assert.equal(userOp.factoryData, '0xabcdef')
  assert.equal(userOp.callGasLimit, 55_000n)
})

test('buildSponsoredUserOp refuses to build without a configured paymaster', () => {
  assert.throws(
    () => buildSponsoredUserOp(input, { ...config, paymaster: '0x0000000000000000000000000000000000000000' }),
    /no paymaster address configured/,
  )
})

test('buildSponsoredUserOp refuses zero fees and priority above max fee', () => {
  assert.throws(() => buildSponsoredUserOp({ ...input, maxFeePerGas: 0n }, config), /maxFeePerGas/)
  assert.throws(
    () => buildSponsoredUserOp({ ...input, maxFeePerGas: 5n, maxPriorityFeePerGas: 6n }, config),
    /maxPriorityFeePerGas/,
  )
})

test('buildSponsoredUserOp refuses an invalid sender', () => {
  assert.throws(
    () => buildSponsoredUserOp({ ...input, sender: 'not-an-address' as never }, config),
    /invalid sender/,
  )
})

test('getPaymasterAndData packs paymaster + limits + data', () => {
  const userOp = buildSponsoredUserOp(input, config)
  const pad = getPaymasterAndData(userOp)
  assert.equal(pad.slice(0, 42).toLowerCase(), PAYMASTER)
  assert.equal(pad.length, 2 + 40 + 32 + 32)
  // verification gas limit 100_000 = 0x186a0 in the 16-byte slot
  assert.equal(BigInt(`0x${pad.slice(42, 74)}`), 100_000n)
  assert.equal(BigInt(`0x${pad.slice(74, 106)}`), 50_000n)
})

test('normalizeUserOp passes an unpacked (viem) UserOp through', () => {
  const userOp = buildSponsoredUserOp(input, config)
  const back = normalizeUserOp(JSON.parse(JSON.stringify(userOp, (_k, v) => (typeof v === 'bigint' ? `0x${v.toString(16)}` : v))))
  assert.equal(back.sender, SENDER)
  assert.equal(back.paymaster, PAYMASTER)
  assert.equal(back.callGasLimit, 200_000n)
  assert.equal(back.maxFeePerGas, 10n)
})

test('normalizeUserOp unpacks the packed on-chain shape and round-trips', () => {
  const userOp = buildSponsoredUserOp(input, config)
  const packed = packUserOp(userOp)
  const normalized = normalizeUserOp({
    sender: packed.sender,
    nonce: `0x${packed.nonce.toString(16)}`,
    initCode: packed.initCode,
    callData: packed.callData,
    accountGasLimits: packed.accountGasLimits,
    preVerificationGas: `0x${packed.preVerificationGas.toString(16)}`,
    gasFees: packed.gasFees,
    paymasterAndData: packed.paymasterAndData,
    signature: packed.signature,
  })
  assert.equal(normalized.sender, SENDER)
  assert.equal(normalized.callGasLimit, 200_000n)
  assert.equal(normalized.verificationGasLimit, 200_000n)
  assert.equal(normalized.maxFeePerGas, 10n)
  assert.equal(normalized.maxPriorityFeePerGas, 1n)
  assert.equal(normalized.paymaster, PAYMASTER)
  assert.equal(normalized.paymasterVerificationGasLimit, 100_000n)
  assert.equal(normalized.paymasterPostOpGasLimit, 50_000n)
})

test('normalizeUserOp rejects a UserOp with no sender or no gas fields', () => {
  assert.throws(
    () =>
      normalizeUserOp({
        callData: '0x1234',
        nonce: '0x0',
        callGasLimit: '0x100',
        verificationGasLimit: '0x100',
        maxFeePerGas: '0x1',
        maxPriorityFeePerGas: '0x0',
      }),
    /sender/,
  )
  assert.throws(() => normalizeUserOp({ sender: SENDER, callData: '0x1234', nonce: '0x0' }), /callGasLimit/)
})

export type { SponsoredUserOp }
