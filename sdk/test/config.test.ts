import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  ATLANTIC_DEFAULTS,
  ZERO_ADDRESS,
  isPaymasterConfigured,
  loadConfig,
  requirePaymaster,
} from '../src/config.ts'

const PAYMASTER = '0x1111111111111111111111111111111111111111'
const FACTORY = '0x2222222222222222222222222222222222222222'

test('defaults are the public Atlantic constants, shipped config carries the deployed paymaster', () => {
  // The shipped sponsorkit.config.json is synced from the real Atlantic
  // deployment (npm run sync-abi), so the loader finds the real paymaster
  // there even when the explicit path does not exist.
  const config = loadConfig({ configPath: '/definitely/not/a/real/path.json' })
  assert.equal(config.chainId, 688689)
  assert.equal(config.rpcUrl, ATLANTIC_DEFAULTS.rpcUrl)
  assert.equal(config.entryPoint, ATLANTIC_DEFAULTS.entryPoint)
  assert.equal(config.usdc, ATLANTIC_DEFAULTS.usdc)
  assert.equal(config.explorerUrl, ATLANTIC_DEFAULTS.explorerUrl)
  assert.equal(isPaymasterConfigured(config), true)
  assert.equal(requirePaymaster(config), config.paymaster)
})

test('an explicitly zero paymaster is unconfigured and live calls refuse', () => {
  const config = loadConfig({
    configPath: '/definitely/not/a/real/path.json',
    overrides: { paymaster: ZERO_ADDRESS, factory: ZERO_ADDRESS, demoTarget: ZERO_ADDRESS },
  })
  assert.equal(config.paymaster, ZERO_ADDRESS)
  assert.equal(isPaymasterConfigured(config), false)
  assert.throws(() => requirePaymaster(config), /no paymaster address configured/)
})

test('config file values are picked up', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sponsorkit-test-'))
  const path = join(dir, 'sponsorkit.config.json')
  writeFileSync(path, JSON.stringify({ paymaster: PAYMASTER, factory: FACTORY, bundlerUrl: 'http://localhost:3000' }))
  const config = loadConfig({ configPath: path })
  assert.equal(config.paymaster, PAYMASTER)
  assert.equal(config.factory, FACTORY)
  assert.equal(config.bundlerUrl, 'http://localhost:3000')
  assert.equal(config.chainId, 688689) // untouched fields keep defaults
  assert.equal(isPaymasterConfigured(config), true)
  assert.equal(requirePaymaster(config), PAYMASTER)
})

test('env vars override the config file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sponsorkit-test-'))
  const path = join(dir, 'sponsorkit.config.json')
  writeFileSync(path, JSON.stringify({ paymaster: PAYMASTER }))
  const prev = process.env.SPONSORKIT_PAYMASTER
  process.env.SPONSORKIT_PAYMASTER = '0x3333333333333333333333333333333333333333'
  try {
    const config = loadConfig({ configPath: path })
    assert.equal(config.paymaster, '0x3333333333333333333333333333333333333333')
  } finally {
    if (prev === undefined) delete process.env.SPONSORKIT_PAYMASTER
    else process.env.SPONSORKIT_PAYMASTER = prev
  }
})

test('programmatic overrides win over env vars', () => {
  const prev = process.env.SPONSORKIT_RPC_URL
  process.env.SPONSORKIT_RPC_URL = 'https://example.invalid/rpc'
  try {
    const config = loadConfig({
      configPath: '/definitely/not/a/real/path.json',
      overrides: { rpcUrl: 'https://custom.invalid/rpc' },
    })
    assert.equal(config.rpcUrl, 'https://custom.invalid/rpc')
  } finally {
    if (prev === undefined) delete process.env.SPONSORKIT_RPC_URL
    else process.env.SPONSORKIT_RPC_URL = prev
  }
})

test('an invalid address in the config file is rejected, not silently used', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sponsorkit-test-'))
  const path = join(dir, 'sponsorkit.config.json')
  writeFileSync(path, JSON.stringify({ paymaster: 'not-an-address' }))
  assert.throws(() => loadConfig({ configPath: path }), /invalid paymaster address/)
})

test('a malformed config file is rejected with its path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sponsorkit-test-'))
  const path = join(dir, 'sponsorkit.config.json')
  writeFileSync(path, '{ not json')
  assert.throws(() => loadConfig({ configPath: path }), new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

test('an invalid chainId is rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sponsorkit-test-'))
  const path = join(dir, 'sponsorkit.config.json')
  writeFileSync(path, JSON.stringify({ chainId: 'mainnet' }))
  assert.throws(() => loadConfig({ configPath: path }), /invalid chainId/)
})
