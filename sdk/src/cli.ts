#!/usr/bin/env node
/**
 * sponsorkit CLI — quota checks and UserOp preflight from the terminal.
 *
 *   sponsorkit quota <user-address> [--config <path>] [--json]
 *   sponsorkit check --userop <file.json> [--config <path>] [--json]
 *   sponsorkit addresses [--config <path>] [--json]
 *
 * Exit codes for `check`: 0 = sponsored, 1 = would-revert, 2 = quota-exceeded,
 * 3 = usage / input / RPC error. `quota` exits 0 on success, 3 on error.
 * `addresses` never touches the network and always exits 0.
 */
import { readFileSync } from 'node:fs'
import { formatEther, isAddress, type Address } from 'viem'
import { explorerAddressUrl, loadConfig, type SponsorKitConfig } from './config.js'
import { createSponsorKitClient } from './client.js'
import { preflight } from './preflight.js'
import { getQuotaSnapshot } from './quota.js'
import { normalizeUserOp } from './userop.js'

const VERSION = '0.1.0'

function usage(): string {
  return [
    `sponsorkit v${VERSION} — QuotaPaymaster willPay toolkit (Pharos Atlantic Testnet, chain 688689)`,
    '',
    'Usage:',
    '  sponsorkit quota <user-address> [--config <path>] [--json]',
    '  sponsorkit check --userop <file.json> [--config <path>] [--json]',
    '  sponsorkit addresses [--config <path>] [--json]',
    '',
    'Config: sponsorkit.config.json in the working directory (or --config),',
    'overridden by SPONSORKIT_PAYMASTER / SPONSORKIT_RPC_URL / ... env vars.',
    'Exit codes (check): 0 sponsored · 1 would-revert · 2 quota-exceeded · 3 error.',
  ].join('\n')
}

interface GlobalOpts {
  configPath?: string
  json: boolean
}

function parseGlobal(argv: string[]): { command: string; rest: string[]; opts: GlobalOpts } {
  const opts: GlobalOpts = { json: false }
  const rest: string[] = []
  let command = ''
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') opts.json = true
    else if (arg === '--config' && i + 1 < argv.length) opts.configPath = argv[++i]
    else if (arg.startsWith('--config=')) opts.configPath = arg.slice('--config='.length)
    else if (!command && !arg.startsWith('-')) command = arg
    else rest.push(arg)
  }
  return { command, rest, opts }
}

function fail(message: string, code = 3): never {
  console.error(`[sponsorkit] error: ${message}`)
  process.exit(code)
}

function fmtWei(value: bigint): string {
  return `${value.toString()} wei (${formatEther(value)} PHRS)`
}

function printJson(obj: unknown): void {
  // JSON cannot carry bigint — stringify them.
  console.log(JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2))
}

async function cmdQuota(userRaw: string | undefined, config: SponsorKitConfig, asJson: boolean): Promise<void> {
  if (!userRaw || !isAddress(userRaw)) {
    fail('quota needs a valid user address: sponsorkit quota <0x...>')
  }
  const user = userRaw as Address
  const client = createSponsorKitClient(config)
  const snap = await getQuotaSnapshot(client, config, user)
  if (asJson) {
    printJson({ ...snap, explorer: explorerAddressUrl(config, snap.user) })
    return
  }
  console.log(`Quota for ${snap.user} — Pharos Atlantic Testnet (chain ${config.chainId})`)
  console.log(`  Activated by sponsor: ${snap.activated ? 'yes' : 'NO — sponsor must call activate(user) once'} `)
  console.log(`  Sponsored txs today:  ${snap.txCount} / ${snap.txCap} (remaining ${snap.remainingTx})`)
  console.log(`  Gas spent today:      ${fmtWei(snap.spent)} (cap ${fmtWei(snap.gasCap)}, remaining ${fmtWei(snap.remainingGas)})`)
  console.log(`  Global budget left:   ${fmtWei(snap.remainingGlobal)} today`)
  console.log(`  Paymaster deposit:    ${fmtWei(snap.deposit)} (EntryPoint balance)`)
  console.log(`  Paymaster:            ${config.paymaster} — ${explorerAddressUrl(config, config.paymaster)}`)
  console.log(`  User:                 ${explorerAddressUrl(config, snap.user)}`)
}

async function cmdCheck(rest: string[], config: SponsorKitConfig, asJson: boolean): Promise<number> {
  let file: string | undefined
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--userop' && i + 1 < rest.length) file = rest[++i]
    else if (rest[i].startsWith('--userop=')) file = rest[i].slice('--userop='.length)
  }
  if (!file) fail('check needs --userop <file.json>')

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file as string, 'utf8'))
  } catch (err) {
    fail(`could not read/parse UserOp file ${file}: ${(err as Error).message}`)
  }
  if (!raw || typeof raw !== 'object') fail('UserOp file must contain a JSON object')
  const userOp = normalizeUserOp(raw as Record<string, unknown>)

  const client = createSponsorKitClient(config)
  const result = await preflight(client, config, userOp)
  if (asJson) {
    printJson(result)
  } else {
    console.log(`Preflight verdict: ${result.verdict.toUpperCase()}`)
    console.log(`Reason: ${result.reason}`)
    console.log(`UserOp hash: ${result.userOpHash}`)
    console.log(`Max cost: ${fmtWei(result.maxCost)}`)
    console.log(
      `Checks: activated=${result.checks.activated} txs=${result.checks.txsUsed}/${result.checks.txCap} ` +
        `remainingGas=${fmtWei(result.checks.remainingGas)} remainingGlobal=${fmtWei(result.checks.remainingGlobal)} ` +
        `deposit=${fmtWei(result.checks.deposit)}`,
    )
    console.log('Note: preflight only simulates — no transaction was sent.')
  }
  return result.verdict === 'sponsored' ? 0 : result.verdict === 'quota-exceeded' ? 2 : 1
}

function cmdAddresses(config: SponsorKitConfig, asJson: boolean): void {
  const addresses = {
    chainId: config.chainId,
    rpcUrl: config.rpcUrl,
    entryPoint: config.entryPoint,
    paymaster: config.paymaster,
    factory: config.factory,
    demoTarget: config.demoTarget,
    bundlerUrl: config.bundlerUrl,
    usdc: config.usdc,
    explorerUrl: config.explorerUrl,
  }
  if (asJson) {
    printJson(addresses)
    return
  }
  const link = (addr: string) => `${explorerAddressUrl(config, addr as Address)}`
  console.log(`SponsorKit addresses — Pharos Atlantic Testnet (chain ${config.chainId})`)
  console.log(`  EntryPoint v0.7:  ${config.entryPoint} — ${link(config.entryPoint)}`)
  console.log(`  QuotaPaymaster:   ${config.paymaster}${config.paymaster === '0x0000000000000000000000000000000000000000' ? ' (NOT DEPLOYED/CONFIGURED YET — run npm run sync-abi after deploy)' : ` — ${link(config.paymaster)}`}`)
  console.log(`  Account factory:  ${config.factory}${config.factory === '0x0000000000000000000000000000000000000000' ? ' (not configured yet)' : ` — ${link(config.factory)}`}`)
  console.log(`  DemoTarget:       ${config.demoTarget}${config.demoTarget === '0x0000000000000000000000000000000000000000' ? ' (not configured yet)' : ` — ${link(config.demoTarget)}`}`)
  console.log(`  USDC (official):  ${config.usdc} — ${link(config.usdc)}`)
  console.log(`  Bundler:          ${config.bundlerUrl || '(not configured)'}`)
  console.log(`  RPC:              ${config.rpcUrl}`)
  console.log(`  Explorer:         ${config.explorerUrl}`)
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(usage())
    process.exit(argv.length === 0 ? 3 : 0)
  }
  if (argv.includes('--version') || argv.includes('-v')) {
    console.log(`sponsorkit ${VERSION}`)
    return
  }
  const { command, rest, opts } = parseGlobal(argv)
  let config: SponsorKitConfig
  try {
    config = loadConfig({ configPath: opts.configPath })
  } catch (err) {
    fail((err as Error).message)
  }

  try {
    switch (command) {
      case 'quota':
        await cmdQuota(rest[0], config, opts.json)
        break
      case 'check': {
        const code = await cmdCheck(rest, config, opts.json)
        process.exit(code)
        break
      }
      case 'addresses':
        cmdAddresses(config, opts.json)
        break
      default:
        console.error(usage())
        fail(`unknown command: ${command || '(none)'}`)
    }
  } catch (err) {
    fail((err as Error).message)
  }
}

main()
