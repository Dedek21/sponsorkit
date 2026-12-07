import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'sync-abi.mjs')
const ZERO = '0x0000000000000000000000000000000000000000'
const PAYMASTER = '0x1111111111111111111111111111111111111111'

const REQUIRED = [
  'quotaOf', 'txsUsedToday', 'txCountToday', 'spentToday', 'remainingToday',
  'remainingGlobalToday', 'spentGlobalToday', 'sponsorDeposit', 'policy',
  'activated', 'validatePaymasterUserOp', 'QuotaExceeded', 'NotActivated',
  'TargetNotAllowed', 'DailyGasCapExceeded', 'GlobalBudgetExceeded',
]

function fakeArtifact() {
  return {
    abi: REQUIRED.map((name) =>
      name[0] === name[0].toUpperCase() && name !== 'QuotaExceeded' && name !== 'NotActivated' &&
      name !== 'TargetNotAllowed' && name !== 'DailyGasCapExceeded' && name !== 'GlobalBudgetExceeded'
        ? { type: 'function', name, inputs: [], outputs: [], stateMutability: 'view' }
        : name.endsWith('Exceeded') || name === 'NotActivated' || name === 'TargetNotAllowed'
          ? { type: 'error', name, inputs: [] }
          : { type: 'function', name, inputs: [], outputs: [], stateMutability: 'view' },
    ),
  }
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'sponsorkit-sync-'))
  const sdkDir = join(base, 'sdk')
  const contractsDir = join(base, 'contracts')
  mkdirSync(join(sdkDir, 'src'), { recursive: true })
  mkdirSync(join(contractsDir, 'out', 'QuotaPaymaster.sol'), { recursive: true })
  writeFileSync(
    join(sdkDir, 'sponsorkit.config.json'),
    JSON.stringify({ paymaster: ZERO, factory: ZERO, demoTarget: ZERO }),
  )
  writeFileSync(join(sdkDir, 'src', 'paymaster-abi.json'), '[]')
  return { base, sdkDir, contractsDir }
}

function run(contractsDir: string, sdkDir: string): string {
  return execFileSync(
    'node',
    [script, '--contracts-dir', contractsDir, '--sdk-dir', sdkDir],
    { encoding: 'utf8' },
  )
}

function readConfig(sdkDir: string) {
  return JSON.parse(readFileSync(join(sdkDir, 'sponsorkit.config.json'), 'utf8'))
}

test('sync-abi: no artifact and no deployments => clean message, exit 0, nothing changed', () => {
  const { sdkDir, contractsDir } = setup()
  const out = run(contractsDir, sdkDir)
  assert.match(out, /no compiled QuotaPaymaster artifact yet/)
  assert.match(out, /no deployments-atlantic\.json yet/)
  assert.equal(readConfig(sdkDir).paymaster, ZERO)
  assert.equal(readFileSync(join(sdkDir, 'src', 'paymaster-abi.json'), 'utf8'), '[]')
})

test('sync-abi: real artifact ABI syncs, but a SIMULATED deployments file must NOT fill in addresses', () => {
  const { sdkDir, contractsDir } = setup()
  writeFileSync(
    join(contractsDir, 'out', 'QuotaPaymaster.sol', 'QuotaPaymaster.json'),
    JSON.stringify(fakeArtifact()),
  )
  writeFileSync(
    join(contractsDir, 'deployments-atlantic.json'),
    JSON.stringify({
      status: 'SIMULATED_ON_LOCAL_ANVIL_NOT_DEPLOYED_ON_ATLANTIC',
      paymaster: PAYMASTER,
      factory: '0x2222222222222222222222222222222222222222',
      demoTarget: '0x3333333333333333333333333333333333333333',
    }),
  )
  const out = run(contractsDir, sdkDir)
  assert.match(out, /wrote .*paymaster-abi\.json/)
  assert.match(out, /NOT a real Atlantic deployment/)
  assert.equal(readConfig(sdkDir).paymaster, ZERO, 'predicted addresses must never be synced as live')
  const abi = JSON.parse(readFileSync(join(sdkDir, 'src', 'paymaster-abi.json'), 'utf8'))
  assert.equal(abi.length, REQUIRED.length)
})

test('sync-abi: a real deployment file DOES fill in placeholder addresses', () => {
  const { sdkDir, contractsDir } = setup()
  writeFileSync(
    join(contractsDir, 'out', 'QuotaPaymaster.sol', 'QuotaPaymaster.json'),
    JSON.stringify(fakeArtifact()),
  )
  writeFileSync(
    join(contractsDir, 'deployments-atlantic.json'),
    JSON.stringify({
      status: 'DEPLOYED_ON_ATLANTIC',
      deployTxHash: '0x' + 'ab'.repeat(32),
      paymaster: PAYMASTER,
      factory: '0x2222222222222222222222222222222222222222',
      demoTarget: '0x3333333333333333333333333333333333333333',
    }),
  )
  const out = run(contractsDir, sdkDir)
  assert.match(out, /config paymaster set to/)
  assert.equal(readConfig(sdkDir).paymaster, PAYMASTER)
  assert.ok(existsSync(join(sdkDir, 'src', 'paymaster-abi.json')))
})

test('sync-abi: a real deployment never overwrites an already-configured address', () => {
  const { sdkDir, contractsDir } = setup()
  writeFileSync(
    join(sdkDir, 'sponsorkit.config.json'),
    JSON.stringify({
      paymaster: '0x9999999999999999999999999999999999999999',
      factory: ZERO,
      demoTarget: ZERO,
    }),
  )
  writeFileSync(
    join(contractsDir, 'out', 'QuotaPaymaster.sol', 'QuotaPaymaster.json'),
    JSON.stringify(fakeArtifact()),
  )
  writeFileSync(
    join(contractsDir, 'deployments-atlantic.json'),
    JSON.stringify({ status: 'DEPLOYED_ON_ATLANTIC', deployTxHash: '0x' + 'ab'.repeat(32), paymaster: PAYMASTER }),
  )
  run(contractsDir, sdkDir)
  const config = readConfig(sdkDir)
  assert.equal(config.paymaster, '0x9999999999999999999999999999999999999999')
})
