/**
 * LIVE tests — skipped by default, never faked.
 *
 * Run with a real deployed QuotaPaymaster configured (sponsorkit.config.json
 * or SPONSORKIT_PAYMASTER) and a funded Atlantic RPC:
 *
 *   SPONSORKIT_LIVE_TEST=1 npm test
 *
 * These hit the live Atlantic testnet (read-only eth_calls, no transactions)
 * and assert against real on-chain state: the paymaster's policy values and
 * a preflight on a real UserOp shape. They fail loudly if the paymaster is
 * not configured — that is the honest signal, not a fake pass.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { isAddress } from 'viem'
import { createSponsorKit } from '../src/client.ts'
import { isPaymasterConfigured, loadConfig } from '../src/config.ts'

const LIVE = process.env.SPONSORKIT_LIVE_TEST === '1'

const liveTest = LIVE ? test : test.skip

liveTest('live: paymaster is configured and policy reads return sane values', async () => {
  const config = loadConfig()
  assert.ok(isPaymasterConfigured(config), 'SPONSORKIT_PAYMASTER (or config paymaster) must be set for live tests')
  assert.ok(isAddress(config.paymaster))
  const kit = createSponsorKit()
  const p = await kit.policy()
  assert.ok(p.dailyTxCap > 0n, 'dailyTxCap should be positive')
  assert.ok(p.dailyGasCap > 0n, 'dailyGasCap should be positive')
  assert.ok(p.globalDailyBudget > 0n, 'globalDailyBudget should be positive')
})

liveTest('live: quota snapshot for an arbitrary address reads without error', async () => {
  const kit = createSponsorKit()
  const snap = await kit.quotaOf('0x0000000000000000000000000000000000000001')
  assert.equal(snap.activated, false)
  assert.equal(snap.txCount, 0n)
  assert.ok(snap.remainingTx <= snap.txCap)
  assert.ok(typeof snap.deposit === 'bigint')
})

liveTest('live: preflight of an unactivated user returns would-revert, no tx sent', async () => {
  const kit = createSponsorKit()
  const userOp = kit.buildSponsoredUserOp({
    sender: '0x0000000000000000000000000000000000000001',
    nonce: 0n,
    callData: '0x',
    maxFeePerGas: 1_000_000_000n,
    maxPriorityFeePerGas: 0n,
  })
  const result = await kit.preflight(userOp)
  assert.equal(result.verdict, 'would-revert')
  assert.match(result.reason, /not been activated/)
})
