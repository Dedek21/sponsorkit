// Syncs contract deployment addresses + proof hashes into the frontend.
// Reads ../contracts/deployments-atlantic.json and ../proof/proof-hashes.json
// when the contracts / proof-packager agents have written them; otherwise
// writes clearly-marked placeholder files so the app still builds and shows
// "not deployed / proof pending" states instead of fake numbers.
// Run automatically as `prebuild`, or manually:
//   node scripts/sync-config.mjs
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const deploymentsPath = join(root, '..', 'contracts', 'deployments-atlantic.json')
const proofPath = join(root, '..', 'proof', 'proof-hashes.json')
const outPath = join(root, 'src', 'generated-config.json')
const proofOutPath = join(root, 'src', 'generated-proof.json')

const PLACEHOLDER = {
  paymaster: '0x0000000000000000000000000000000000000000',
  simpleAccountFactory: '0x0000000000000000000000000000000000000000',
  demoTarget: '0x0000000000000000000000000000000000000000',
  bundlerUrl: '',
  entryPoint: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  deployed: false,
}

// Proof-pack hashes. Empty string = not produced yet; the UI shows "pending".
const PROOF_PLACEHOLDER = {
  accountB: '',
  accountAActivationTx: '',
  accountBControlTx: '',
  accountBSponsoredTxs: [],
  fourthAttemptDenialTx: '',
  fourthAttemptDenialReason: '',
  ready: false,
}

function pick(obj, keys) {
  for (const k of keys) {
    if (obj && typeof obj[k] === 'string' && obj[k].startsWith('0x')) return obj[k]
  }
  return undefined
}

function pickStr(obj, keys) {
  for (const k of keys) {
    if (obj && typeof obj[k] === 'string' && obj[k].length > 0) return obj[k]
  }
  return ''
}

function pickTxArray(obj, keys) {
  for (const k of keys) {
    const v = obj?.[k]
    if (Array.isArray(v)) return v.filter((x) => typeof x === 'string' && x.startsWith('0x'))
    if (typeof v === 'string' && v.startsWith('0x')) return [v]
  }
  return []
}

let out = { ...PLACEHOLDER }
if (existsSync(deploymentsPath)) {
  try {
    const raw = JSON.parse(readFileSync(deploymentsPath, 'utf8'))
    // SAFETY GATE (2026-12-08): a local-anvil simulation file is NOT a deployment.
    // Only accept the file when its status proves a real Atlantic deployment.
    // Simulation files (e.g. status SIMULATED_ON_LOCAL_ANVIL_NOT_DEPLOYED_ON_ATLANTIC)
    // carry predicted addresses with no code on Atlantic — copying them would
    // present fake addresses as deployed. Refuse them and keep placeholders.
    const status = typeof raw.status === 'string' ? raw.status.toUpperCase() : ''
    const isRealDeployment =
      status.includes('DEPLOYED') &&
      !status.includes('SIMULATED') &&
      !status.includes('NOT_DEPLOYED')
    if (!isRealDeployment) {
      console.warn(
        `[sync-config] REFUSED ${deploymentsPath}: status=${JSON.stringify(raw.status)} is not a real Atlantic deployment; using placeholders`,
      )
    } else {
      const flat = { ...raw, ...(raw.contracts ?? {}), ...(raw.addresses ?? {}) }
      out = {
        paymaster:
          pick(flat, ['paymaster', 'quotaPaymaster', 'QuotaPaymaster', 'paymasterAddress']) ??
          PLACEHOLDER.paymaster,
        simpleAccountFactory:
          pick(flat, ['simpleAccountFactory', 'factory', 'SimpleAccountFactory', 'factoryAddress']) ??
          PLACEHOLDER.simpleAccountFactory,
        demoTarget:
          pick(flat, ['demoTarget', 'DemoTarget', 'demoTargetAddress']) ?? PLACEHOLDER.demoTarget,
        bundlerUrl:
          typeof flat.bundlerUrl === 'string'
            ? flat.bundlerUrl
            : typeof flat.bundler === 'string'
              ? flat.bundler
              : '',
        entryPoint:
          pick(flat, ['entryPoint', 'entrypoint', 'EntryPoint']) ?? PLACEHOLDER.entryPoint,
        deployed: true,
      }
      console.log(`[sync-config] loaded REAL Atlantic deployments from ${deploymentsPath}`)
    }
  } catch (err) {
    console.warn(`[sync-config] could not parse ${deploymentsPath}: ${err.message}; using placeholders`)
  }
} else {
  console.log('[sync-config] no deployments-atlantic.json yet; using placeholders (contracts not deployed)')
}

writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n')
console.log(`[sync-config] wrote ${outPath} (deployed=${out.deployed})`)

// --- Proof hashes (proof/proof-hashes.json, written by the proof packager) ---
// The proof packager writes hashes nested under `steps` (steps.activation,
// steps.sponsored[], steps.controlPreActivation / steps.fourthAttempt error
// strings); the flat keys below are the legacy layout. Read both, nested
// first via the flat fallback — every hash comes from the real proof file,
// never invented.
function firstTxHash(text) {
  if (typeof text !== 'string') return ''
  const m = text.match(/0x[0-9a-fA-F]{64}/)
  return m ? m[0] : ''
}

let proof = { ...PROOF_PLACEHOLDER }
let proofBundler = ''
if (existsSync(proofPath)) {
  try {
    const raw = JSON.parse(readFileSync(proofPath, 'utf8'))
    const flat = { ...raw, ...(raw.proof ?? {}), ...(raw.hashes ?? {}) }
    const steps = raw.steps ?? {}
    if (typeof raw.bundler === 'string' && raw.bundler.length > 0) {
      // Local demo: the proof ran against the handleOps shim on localhost.
      // Normalize to 127.0.0.1 so the browser demo hits the shim directly.
      proofBundler = raw.bundler.replace('localhost', '127.0.0.1')
    }
    let sponsored = pickTxArray(flat, [
      'accountBSponsoredTxs',
      'sponsoredTxs',
      'accountBSponsoredTxHashes',
    ])
    if (sponsored.length === 0 && Array.isArray(steps.sponsored)) {
      sponsored = steps.sponsored
        .map((s) => s?.txHash)
        .filter((h) => typeof h === 'string' && h.startsWith('0x'))
    }
    const activation =
      pick(flat, ['accountAActivationTx', 'activationTx', 'accountAActivation']) ??
      steps.activation?.activate?.hash ??
      steps.activation?.hash ??
      ''
    const controlTx =
      pick(flat, ['accountBControlTx', 'controlTx', 'accountBControl']) ??
      firstTxHash(steps.controlPreActivation?.error) ??
      ''
    const denialTx =
      pick(flat, ['fourthAttemptDenialTx', 'denialTx', 'fourthAttemptTx']) ??
      firstTxHash(steps.fourthAttempt?.error) ??
      ''
    const denialReason =
      pickStr(flat, ['fourthAttemptDenialReason', 'denialReason', 'revertReason']) ||
      (typeof steps.fourthAttempt?.error === 'string' && steps.fourthAttempt.error.includes('QuotaExceeded')
        ? 'QuotaExceeded'
        : '') ||
      steps.fourthAttempt?.expected ||
      ''
    // SAFETY GATE (2026-12-08): only claim ready when real proof hashes exist.
    // A blocked/empty proof file (no activation tx, no sponsored txs) must not
    // present the Proof panel as ready.
    const hasRealProof = activation !== '' && sponsored.length > 0
    if (!hasRealProof) {
      console.warn(
        `[sync-config] proof file ${proofPath} has no real hashes yet (blocked/empty); using proof placeholders`,
      )
    } else {
      proof = {
        accountB: pick(flat, ['accountB', 'accountBAddress', 'bAddress']) ?? '',
        accountAActivationTx: activation,
        accountBControlTx: controlTx,
        accountBSponsoredTxs: sponsored,
        fourthAttemptDenialTx: denialTx,
        fourthAttemptDenialReason: denialReason,
        ready: true,
      }
      console.log(`[sync-config] loaded proof hashes from ${proofPath}`)
    }
  } catch (err) {
    console.warn(`[sync-config] could not parse ${proofPath}: ${err.message}; using proof placeholders`)
  }
} else {
  console.log('[sync-config] no proof/proof-hashes.json yet; using proof placeholders (proof pending)')
}

writeFileSync(proofOutPath, JSON.stringify(proof, null, 2) + '\n')
console.log(`[sync-config] wrote ${proofOutPath} (ready=${proof.ready})`)

// Bundler URL for local demo use: the deployments file carries none, so take
// it from the proof file (the handleOps shim the proof ran against). Only
// fills the empty value — a bundlerUrl already in deployments wins.
if (!out.bundlerUrl && proofBundler) {
  out.bundlerUrl = proofBundler
  writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n')
  console.log(`[sync-config] bundlerUrl set from proof file: ${out.bundlerUrl}`)
}

// Public bundler endpoint (2026-12-08): the Cloudflare Worker at
// sponsorkit-bundler.dedek21.workers.dev is LIVE and verified end-to-end.
// The hosted frontend MUST use it — a public deployment cannot reach the
// local shim on 127.0.0.1:3000. When bundler/public-endpoint.json records a
// LIVE public URL, it wins over the proof file's localhost value (the local
// shim is only a fallback now). VITE_BUNDLER_URL still wins at runtime via
// config.ts if a build needs to override this.
const publicEndpointPath = join(root, '..', 'bundler', 'public-endpoint.json')
if (existsSync(publicEndpointPath)) {
  try {
    const pub = JSON.parse(readFileSync(publicEndpointPath, 'utf8'))
    const status = typeof pub.status === 'string' ? pub.status.toUpperCase() : ''
    const url = typeof pub.public_bundler_url === 'string' ? pub.public_bundler_url : ''
    if (status.includes('LIVE') && url.startsWith('https://')) {
      if (out.bundlerUrl !== url) {
        out.bundlerUrl = url
        writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n')
      }
      console.log(`[sync-config] bundlerUrl set from LIVE public endpoint: ${url}`)
    } else {
      console.warn(
        `[sync-config] public-endpoint.json is not LIVE (status=${JSON.stringify(pub.status)}); keeping bundlerUrl=${out.bundlerUrl || '(empty)'}`,
      )
    }
  } catch (err) {
    console.warn(`[sync-config] could not parse ${publicEndpointPath}: ${err.message}`)
  }
}
