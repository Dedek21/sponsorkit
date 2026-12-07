#!/usr/bin/env node
/**
 * SponsorKit — proof verifier (Pharos Atlantic Testnet).
 *
 * Re-checks EVERY tx hash recorded in proof/proof-hashes.json against LIVE
 * chain state. A hash is only called VERIFIED when BOTH of these hold:
 *
 *   1. Atlantic RPC returns a transaction receipt for it
 *      (eth_getTransactionReceipt): it exists on-chain, with status,
 *      block number, from/to and gas used.
 *   2. The Atlantic explorer page for it responds (HTTP 200).
 *
 * It also re-reads Account B's PHRS balance live (EOA + smart account) and
 * compares it with the AFTER snapshot recorded by run-proof.mjs, so the
 * "Account B stays 0 PHRS" claim is re-proven at verification time, not
 * just at run time.
 *
 * Usage:
 *   node verify-proof.mjs [--proof <path>]
 *
 * Output: proof/proof-verification.json + a human-readable verdict on stdout.
 * Exit code 0 only if EVERY recorded hash verifies AND Account B is still
 * 0 PHRS. Any hash that cannot be verified is listed as UNVERIFIED with the
 * reason — it is NEVER presented as proof.
 *
 * Free testnet only. Read-only: sends no transactions.
 */
import { createPublicClient, http, formatEther, formatUnits } from "viem";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const DIR = dirname(fileURLToPath(import.meta.url));
const RPC_URL = process.env.RPC_URL || "https://atlantic.dplabs-internal.com";
const EXPLORER = "https://atlantic.pharosscan.xyz";
const CHAIN_ID = 688689;

const proofArg = process.argv.indexOf("--proof");
const PROOF_PATH =
  proofArg >= 0 ? process.argv[proofArg + 1] : join(DIR, "proof-hashes.json");
const OUT_PATH = join(DIR, "proof-verification.json");

if (!existsSync(PROOF_PATH)) {
  console.error(`ERROR: proof file not found: ${PROOF_PATH}`);
  console.error(`  Run "node run-proof.mjs" (live) first — there is nothing to verify yet.`);
  process.exit(1);
}
const proof = JSON.parse(readFileSync(PROOF_PATH, "utf8"));
if (proof.dryRun) {
  console.error("ERROR: proof file is a DRY-RUN artifact (dryRun: true) — it contains no real hashes.");
  console.error("  Run \"node run-proof.mjs\" live, then verify that output.");
  process.exit(1);
}

const publicClient = createPublicClient({
  chain: {
    id: CHAIN_ID,
    name: "Pharos Atlantic Testnet",
    nativeCurrency: { name: "PHRS", symbol: "PHRS", decimals: 18 },
    rpcUrls: { default: { http: [RPC_URL] } },
  },
  transport: http(RPC_URL),
});

const results = { verifiedAt: new Date().toISOString(), rpc: RPC_URL, explorer: EXPLORER, hashes: {}, balances: {}, allVerified: false };

// Collect every tx hash in the proof file, with its role.
function collectHashes(obj, path, out) {
  if (!obj || typeof obj !== "object") return;
  for (const [k, v] of Object.entries(obj)) {
    if (k === "hash" && typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v)) {
      out.push({ role: path, hash: v });
    } else if (k === "txHash" && typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v)) {
      out.push({ role: path, hash: v });
    } else if (typeof v === "object") {
      collectHashes(v, path ? `${path}.${k}` : k, out);
    }
  }
}
const hashes = [];
collectHashes(proof.steps || {}, "", hashes);
// De-duplicate (same hash may appear under two keys).
const seen = new Set();
const unique = hashes.filter((h) => (seen.has(h.hash) ? false : (seen.add(h.hash), true)));

async function explorerCheck(hash) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 20000);
    const res = await fetch(`${EXPLORER}/tx/${hash}`, {
      signal: ctrl.signal,
      headers: { "user-agent": "SponsorKit-proof-verifier/1.0" },
    });
    clearTimeout(t);
    const body = await res.text();
    return {
      httpStatus: res.status,
      pageContainsHash: body.toLowerCase().includes(hash.toLowerCase()),
      url: `${EXPLORER}/tx/${hash}`,
    };
  } catch (e) {
    return { httpStatus: null, pageContainsHash: false, error: String(e.message || e).slice(0, 200), url: `${EXPLORER}/tx/${hash}` };
  }
}

console.log(`Verifying ${unique.length} tx hash(es) from ${PROOF_PATH} against live Atlantic state...\n`);
let allOk = true;
for (const { role, hash } of unique) {
  const entry = { role, hash, explorerUrl: `${EXPLORER}/tx/${hash}` };
  try {
    const receipt = await publicClient.getTransactionReceipt({ hash });
    entry.rpc = {
      found: true,
      status: receipt.status,
      blockNumber: receipt.blockNumber.toString(),
      from: receipt.from,
      to: receipt.to,
      gasUsed: receipt.gasUsed.toString(),
    };
  } catch (e) {
    entry.rpc = { found: false, error: String(e.message || e).slice(0, 300) };
  }
  entry.explorer = await explorerCheck(hash);
  const rpcOk = entry.rpc.found === true && entry.rpc.status === "success";
  const explorerOk = entry.explorer.httpStatus === 200;
  entry.verdict = rpcOk && explorerOk ? "VERIFIED" : rpcOk ? "RPC-VERIFIED-ONLY (explorer page did not return 200 — do not cite as explorer-verified)" : "UNVERIFIED";
  if (entry.verdict !== "VERIFIED") allOk = false;
  console.log(`  [${entry.verdict}] ${role}\n      ${hash}\n      rpc: ${entry.rpc.found ? `block ${entry.rpc.blockNumber} status=${entry.rpc.status} from=${entry.rpc.from} to=${entry.rpc.to}` : `NOT FOUND (${entry.rpc.error || "no receipt"})`} | explorer: HTTP ${entry.explorer.httpStatus}`);
  results.hashes[role] = entry;
}

// Re-prove the stays-0-PHRS claim live.
console.log("\nRe-reading Account B balances live...");
const deployments = proof.deployments || {};
const smartAccount =
  proof.steps?.before?.balances?.smartAccount ||
  proof.steps?.after?.balances?.smartAccount;
try {
  const [eoaPh, smartPh] = await Promise.all([
    publicClient.getBalance({ address: proof.accountB }),
    smartAccount ? publicClient.getBalance({ address: smartAccount }) : Promise.resolve(null),
  ]);
  results.balances = {
    accountB_EOA_PHRS_now: formatEther(eoaPh),
    accountB_smartAccount_PHRS_now: smartPh === null ? null : formatEther(smartPh),
    recordedAfter_EOA_PHRS: proof.steps?.after?.balances?.accountB_EOA_PHRS ?? null,
    recordedAfter_smartAccount_PHRS: proof.steps?.after?.balances?.accountB_smartAccount_PHRS ?? null,
    stillZero: eoaPh === 0n && (smartPh === null || smartPh === 0n),
  };
  console.log(`  B EOA now: ${results.balances.accountB_EOA_PHRS_now} PHRS (recorded after: ${results.balances.recordedAfter_EOA_PHRS})`);
  console.log(`  B smart account now: ${results.balances.accountB_smartAccount_PHRS_now} PHRS (recorded after: ${results.balances.recordedAfter_smartAccount_PHRS})`);
  if (!results.balances.stillZero) {
    allOk = false;
    console.log("  WARNING: Account B no longer holds 0 PHRS — the gasless claim does NOT hold at verification time.");
  }
} catch (e) {
  allOk = false;
  results.balances = { error: String(e.message || e).slice(0, 300) };
  console.log(`  ERROR reading balances live: ${results.balances.error}`);
}

if (unique.length === 0) {
  allOk = false;
  console.log("\nNo tx hashes found in the proof file — nothing was verified.");
}
results.allVerified = allOk;
results.hashCount = unique.length;
results.verifiedCount = Object.values(results.hashes).filter((h) => h.verdict === "VERIFIED").length;
writeFileSync(OUT_PATH, JSON.stringify(results, null, 2) + "\n");
console.log(`\n${allOk ? "ALL VERIFIED" : "NOT FULLY VERIFIED"} — ${results.verifiedCount}/${unique.length} hashes VERIFIED (RPC receipt + explorer 200).`);
console.log(`Wrote ${OUT_PATH}`);
if (!allOk) {
  console.log("Do NOT submit hashes marked UNVERIFIED / RPC-VERIFIED-ONLY as explorer-verified proof. Fix the underlying run first.");
  process.exit(1);
}
