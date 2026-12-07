import assert from 'node:assert/strict'
import test from 'node:test'
import {
  encodePaymasterError,
  extractRevert,
  mapErrorNameToVerdict,
  mapRevertDataToVerdict,
  mapSimulationErrorToVerdict,
} from '../src/preflight.ts'
import { packUserOp, userOpMaxCost, type SponsoredUserOp } from '../src/userop.ts'

const USER = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const TARGET = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

test('QuotaExceeded maps to quota-exceeded with the counts in the reason', () => {
  const { verdict, reason } = mapErrorNameToVerdict('QuotaExceeded', [USER, 3n, 3n])
  assert.equal(verdict, 'quota-exceeded')
  assert.match(reason, /3 of 3/)
})

test('DailyGasCapExceeded maps to quota-exceeded with the numbers', () => {
  const { verdict, reason } = mapErrorNameToVerdict('DailyGasCapExceeded', [USER, 900n, 200n, 1000n])
  assert.equal(verdict, 'quota-exceeded')
  assert.match(reason, /900/)
  assert.match(reason, /1000/)
})

test('GlobalBudgetExceeded maps to quota-exceeded', () => {
  const { verdict } = mapErrorNameToVerdict('GlobalBudgetExceeded', [500n, 200n, 600n])
  assert.equal(verdict, 'quota-exceeded')
})

test('NotActivated / TargetNotAllowed / UnknownCallSelector map to would-revert', () => {
  for (const [name, args] of [
    ['NotActivated', [USER]],
    ['TargetNotAllowed', [TARGET]],
    ['UnknownCallSelector', ['0xdeadbeef']],
    ['MalformedCallData', []],
  ] as const) {
    const { verdict, reason } = mapErrorNameToVerdict(name, args as readonly unknown[])
    assert.equal(verdict, 'would-revert', name)
    assert.ok(reason.length > 10, name)
  }
})

test('raw revert data decodes through the real paymaster ABI', () => {
  const data = encodePaymasterError('QuotaExceeded', [USER, 3n, 3n])
  const { verdict, reason } = mapRevertDataToVerdict(data)
  assert.equal(verdict, 'quota-exceeded')
  assert.match(reason, /3 of 3/)
})

test('undecodable revert data is would-revert, never a crash', () => {
  const { verdict, reason } = mapRevertDataToVerdict('0x12345678')
  assert.equal(verdict, 'would-revert')
  assert.match(reason, /undecodable/)
})

test('extractRevert walks viem-style cause chains', () => {
  const inner = new Error('reverted') as Error & { errorName?: string; args?: unknown[] }
  inner.errorName = 'TargetNotAllowed'
  inner.args = [TARGET]
  const outer = new Error('execution reverted') as Error & { cause?: unknown }
  outer.cause = inner
  const { verdict, reason } = mapSimulationErrorToVerdict(outer)
  assert.equal(verdict, 'would-revert')
  assert.match(reason, new RegExp(TARGET.slice(2, 10), 'i'))
})

test('extractRevert finds hex revert data embedded in a message', () => {
  const data = encodePaymasterError('DailyGasCapExceeded', [USER, 900n, 200n, 1000n])
  const err = new Error(`call failed: ${data} (something)`)
  const { verdict } = mapSimulationErrorToVerdict(err)
  assert.equal(verdict, 'quota-exceeded')
})

test('userOpMaxCost follows the EntryPoint v0.7 prefund formula', () => {
  const userOp = {
    callGasLimit: 100_000n,
    verificationGasLimit: 150_000n,
    preVerificationGas: 50_000n,
    paymasterVerificationGasLimit: 80_000n,
    paymasterPostOpGasLimit: 20_000n,
    maxFeePerGas: 2n,
  }
  // (100k + 150k + 50k + 80k + 20k) * 2 = 800_000
  assert.equal(userOpMaxCost(userOp), 800_000n)
})

test('userOpMaxCost tolerates a UserOp without a paymaster', () => {
  const userOp = {
    callGasLimit: 100_000n,
    verificationGasLimit: 100_000n,
    preVerificationGas: 50_000n,
    maxFeePerGas: 3n,
  }
  assert.equal(userOpMaxCost(userOp), 750_000n)
})

const baseUserOp: SponsoredUserOp = {
  sender: USER,
  nonce: 7n,
  callData: '0x12345678',
  callGasLimit: 100_000n,
  verificationGasLimit: 150_000n,
  preVerificationGas: 50_000n,
  maxFeePerGas: 10n,
  maxPriorityFeePerGas: 2n,
  paymaster: '0xcccccccccccccccccccccccccccccccccccccccc',
  paymasterVerificationGasLimit: 80_000n,
  paymasterPostOpGasLimit: 20_000n,
  paymasterData: '0x',
  signature: '0x',
}

test('packUserOp packs gas limits/fees into the v0.7 bytes32 slots', () => {
  const packed = packUserOp(baseUserOp)
  assert.equal(packed.sender, USER)
  assert.equal(packed.nonce, 7n)
  assert.equal(packed.initCode, '0x')
  // accountGasLimits = verificationGasLimit << 128 | callGasLimit
  assert.equal(BigInt(packed.accountGasLimits) >> 128n, 150_000n)
  assert.equal(BigInt(packed.accountGasLimits) & ((1n << 128n) - 1n), 100_000n)
  // gasFees = maxPriorityFeePerGas << 128 | maxFeePerGas
  assert.equal(BigInt(packed.gasFees) >> 128n, 2n)
  assert.equal(BigInt(packed.gasFees) & ((1n << 128n) - 1n), 10n)
  // paymasterAndData = paymaster (20B) ++ verificationGas (16B) ++ postOpGas (16B) ++ data
  assert.equal(packed.paymasterAndData.slice(0, 42).toLowerCase(), '0xcccccccccccccccccccccccccccccccccccccccc')
  assert.equal(packed.paymasterAndData.length, 2 + 40 + 32 + 32)
})

test('packUserOp folds factory + factoryData into initCode', () => {
  const packed = packUserOp({
    ...baseUserOp,
    factory: '0xdddddddddddddddddddddddddddddddddddddddd',
    factoryData: '0xabcdef',
  })
  assert.equal(packed.initCode, '0xddddddddddddddddddddddddddddddddddddddddabcdef')
})
