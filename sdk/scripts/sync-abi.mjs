// Syncs the QuotaPaymaster ABI (and, when available, deployment addresses)
// from the contracts project into this SDK package.
//
// Reads:
//   ../contracts/out/QuotaPaymaster.sol/QuotaPaymaster.json  (Foundry artifact)
//   ../contracts/deployments-atlantic.json                   (written by the deploy script)
//
// Writes:
//   src/paymaster-abi.json        — the paymaster ABI used by src/abi.ts
//   sponsorkit.config.json        — fills in paymaster/factory/demoTarget ONLY
//                                   when they are still zero-address placeholders
//
// If the contracts have not been built/deployed yet, this script prints a
// clean message and exits 0 — the package keeps its documented-interface stub
// ABI and placeholder config, and still builds/tests. It never invents an
// address or a hash.
//
// Usage:
//   node scripts/sync-abi.mjs [--contracts-dir <path>] [--sdk-dir <path>]
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const sdkDir = argValue('--sdk-dir') ?? join(dirname(fileURLToPath(import.meta.url)), '..')
const contractsDir =
  argValue('--contracts-dir') ??
  process.env.SPONSORKIT_CONTRACTS_DIR ??
  join(sdkDir, '..', 'contracts')

const artifactPath = join(contractsDir, 'out', 'QuotaPaymaster.sol', 'QuotaPaymaster.json')
const deploymentsPath = join(contractsDir, 'deployments-atlantic.json')
const abiOutPath = join(sdkDir, 'src', 'paymaster-abi.json')
const configPath = join(sdkDir, 'sponsorkit.config.json')

const ZERO = '0x0000000000000000000000000000000000000000'

// Functions/views/errors the SDK relies on. If the synced ABI is missing any
// of these, the build would silently break — fail loudly instead.
const REQUIRED = [
  'quotaOf',
  'txsUsedToday',
  'txCountToday',
  'spentToday',
  'remainingToday',
  'remainingGlobalToday',
  'spentGlobalToday',
  'sponsorDeposit',
  'policy',
  'activated',
  'validatePaymasterUserOp',
  'QuotaExceeded',
  'NotActivated',
  'TargetNotAllowed',
  'DailyGasCapExceeded',
  'GlobalBudgetExceeded',
]

function argValue(flag) {
  const i = process.argv.indexOf(flag)
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined
}

function isAddress(v) {
  return typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v)
}

let syncedAbi = false
if (!existsSync(artifactPath)) {
  console.log(
    `[sync-abi] no compiled QuotaPaymaster artifact yet at ${artifactPath} — ` +
      'contracts not built/deployed. Keeping the existing src/paymaster-abi.json stub; ' +
      'the package still builds and tests against the documented interface.',
  )
} else {
  try {
    const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'))
    const abi = artifact.abi
    if (!Array.isArray(abi) || abi.length === 0) {
      throw new Error('artifact has no abi array')
    }
    const names = new Set(abi.map((e) => e.name).filter(Boolean))
    const missing = REQUIRED.filter((n) => !names.has(n))
    if (missing.length > 0) {
      throw new Error(`artifact ABI is missing required entries: ${missing.join(', ')}`)
    }
    writeFileSync(abiOutPath, JSON.stringify(abi, null, 2) + '\n')
    syncedAbi = true
    console.log(`[sync-abi] wrote ${abiOutPath} (${abi.length} ABI entries from ${artifactPath})`)
  } catch (err) {
    console.error(`[sync-abi] ERROR reading ${artifactPath}: ${err.message}`)
    console.error('[sync-abi] keeping the existing src/paymaster-abi.json; fix the artifact and re-run.')
    process.exit(1)
  }
}

// --- Deployment addresses: fill placeholders only, never overwrite a real value ---
// SAFETY GATE: only sync addresses from a REAL Atlantic deployment. The
// contracts agent writes deployments-atlantic.json from a local-anvil
// simulation first (status SIMULATED_ON_LOCAL_ANVIL_NOT_DEPLOYED_ON_ATLANTIC,
// addresses are PREDICTED CREATE addresses). Syncing those would present
// undeployed addresses as live — so a simulation/prediction file is skipped
// with a clear message, and the config keeps its zero placeholders.
function isRealDeployment(raw) {
  if (raw.deployed === true) return true
  const status = typeof raw.status === 'string' ? raw.status : ''
  if (/simulat/i.test(status) || /not.?deployed/i.test(status) || /predict/i.test(status)) {
    return false
  }
  if (/deploy/i.test(status)) return true
  // No status marker at all: only trust the file if it carries real tx hashes.
  const flat = { ...raw, ...(raw.contracts ?? {}), ...(raw.addresses ?? {}) }
  const txKeys = ['deployTxHash', 'deploymentTxHash', 'transactionHash', 'txHash', 'deployTx']
  if (txKeys.some((k) => typeof flat[k] === 'string' && flat[k].startsWith('0x') && flat[k].length > 10)) {
    return true
  }
  if (Array.isArray(raw.transactions) && raw.transactions.length > 0) return true
  if (Array.isArray(raw.txHashes) && raw.txHashes.length > 0) return true
  return false
}

if (!existsSync(deploymentsPath)) {
  console.log(
    '[sync-abi] no deployments-atlantic.json yet — contracts not deployed; ' +
      'sponsorkit.config.json keeps its placeholder (zero) paymaster/factory/demoTarget addresses.',
  )
} else if (!isRealDeployment(JSON.parse(readFileSync(deploymentsPath, 'utf8')))) {
  console.log(
    '[sync-abi] deployments-atlantic.json exists but is NOT a real Atlantic deployment ' +
      '(simulation / predicted addresses — see its "status" field). ' +
      'Skipping address sync; sponsorkit.config.json keeps its zero placeholders until the real deploy lands.',
  )
} else {
  try {
    const raw = JSON.parse(readFileSync(deploymentsPath, 'utf8'))
    const flat = { ...raw, ...(raw.contracts ?? {}), ...(raw.addresses ?? {}) }
    const config = JSON.parse(readFileSync(configPath, 'utf8'))
    const pick = (keys) => {
      for (const k of keys) {
        if (isAddress(flat[k])) return flat[k]
      }
      return undefined
    }
    const updates = {
      paymaster: pick(['paymaster', 'quotaPaymaster', 'QuotaPaymaster', 'paymasterAddress']),
      factory: pick(['simpleAccountFactory', 'factory', 'SimpleAccountFactory', 'factoryAddress']),
      demoTarget: pick(['demoTarget', 'DemoTarget', 'demoTargetAddress']),
    }
    let changed = false
    // PAYMASTER SWAP (2026-12-08): the paymaster was redeployed with a
    // ValidationDataLib fix; deployments-atlantic.json records the orphaned
    // address under `supersededPaymaster`. If the config still points at the
    // superseded paymaster, swap it to the live one — a redeploy is the one
    // case where a real (non-zero) config value must be overwritten.
    const superseded = raw.supersededPaymaster?.address
    if (
      isAddress(superseded) &&
      isAddress(config.paymaster) &&
      config.paymaster.toLowerCase() === superseded.toLowerCase() &&
      updates.paymaster &&
      updates.paymaster.toLowerCase() !== superseded.toLowerCase()
    ) {
      console.log(
        `[sync-abi] paymaster SWAP: config held superseded ${config.paymaster}, ` +
          `replacing with live ${updates.paymaster}`,
      )
      config.paymaster = updates.paymaster
      changed = true
    }
    for (const [key, addr] of Object.entries(updates)) {
      if (addr && (!isAddress(config[key]) || config[key].toLowerCase() === ZERO)) {
        config[key] = addr
        changed = true
        console.log(`[sync-abi] config ${key} set to ${addr}`)
      }
    }
    if (changed) {
      writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n')
      console.log(`[sync-abi] updated ${configPath}`)
    } else {
      console.log('[sync-abi] deployments found but config already has real addresses; nothing changed')
    }
  } catch (err) {
    console.warn(`[sync-abi] could not sync deployment addresses: ${err.message}; ABI sync unaffected`)
  }
}

if (syncedAbi) {
  console.log('[sync-abi] done — ABI is from the real compiled QuotaPaymaster artifact.')
} else {
  console.log('[sync-abi] done — stub ABI retained (see message above).')
}
