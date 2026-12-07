#!/usr/bin/env node
/**
 * SponsorKit proof-flow runner — executes the judged end-to-end gasless proof
 * (challenge-rules.md: Account A activation, Account B control failure,
 * 3 sponsored UserOps, 4th rejected by quota, Account B stays 0 PHRS).
 *
 * What this script does (and does NOT do):
 *  - DOES: submit already-signed UserOps through the bundler (Alto RPC first,
 *    handleOps relayer as fallback), run the unsponsored control simulation,
 *    read before/after PHRS balances + paymaster EntryPoint deposit, and write
 *    a machine-readable proof record for the proof packager.
 *  - DOES NOT: build or sign UserOps, deploy contracts, fund the paymaster,
 *    or run Account A's activation tx. Those belong to the contracts agent
 *    (deployments file) and whoever holds Account B's owner key (the
 *    frontend / signing step). This script takes their outputs as inputs:
 *      --deployments <deployments-atlantic.json>   (paymaster, accountB, ...)
 *      --userops     <signed-userops.json>         (array of >= 4 signed v0.7 UserOps)
 *    Account A's activation tx hash is passed with --activation-tx (recorded
 *    verbatim into the proof file; this script does not send it).
 *
 * Usage:
 *   node proof-flow.mjs --deployments ../contracts/deployments-atlantic.json \
 *     --userops ./signed-userops.json --activation-tx 0x... [--dry-run]
 *   --dry-run: run the control simulation + balance reads only, skip submits.
 *
 * Output: --out (default ../proof/bundler-proof.json)
 *   { chainId, entryPoint, paymaster, accountB, activationTx, control,
 *     sponsored: [{ userOpHash, txHash, explorerUrl, status, blockNumber }...],
 *     quotaRejection: {...}, balances: { before, after } }
 *
 * Blocked states (exit 0 with a clear "blocked" record, never a fake pass):
 *   - deployments file missing  -> contracts not deployed yet
 *   - bundler unreachable AND relayer balance 0 -> cannot submit
 *   - fewer than 4 signed UserOps -> cannot prove the quota boundary
 */
import { createPublicClient, http, keccak256, encodeAbiParameters, encodePacked, encodeFunctionData, parseAbiParameters, parseAbi, isAddress, toHex } from "viem";
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from "node:fs";
import { normalizeUserOp } from "./relayer/relay.mjs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const DIR = dirname(fileURLToPath(import.meta.url));
const RPC_URL = process.env.RPC_URL || "https://atlantic.dplabs-internal.com";
const ENTRYPOINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const CHAIN_ID = 688689;
const EXPLORER = "https://atlantic.pharosscan.xyz";
const KEY_FILE = join(DIR, "executor-key.json");

const ENTRYPOINT_ABI = parseAbi([
  "function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address payable beneficiary)",
  "function balanceOf(address account) view returns (uint256)",
  "function getDepositInfo(address account) view returns (uint256 deposit, bool staked, uint112 stake, uint32 unstakeDelaySec, uint48 withdrawTime)",
]);

function fail(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const o = { out: join(DIR, "..", "proof", "bundler-proof.json"), bundlerUrl: "http://127.0.0.1:3000", dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--deployments") o.deployments = argv[++i];
    else if (a === "--userops") o.userops = argv[++i];
    else if (a === "--activation-tx") o.activationTx = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--bundler-url") o.bundlerUrl = argv[++i];
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--help" || a === "-h") {
      console.log("usage: node proof-flow.mjs --deployments <json> --userops <json> [--activation-tx 0x..] [--dry-run] [--out <path>] [--bundler-url <url>]");
      process.exit(0);
    } else fail(`unknown argument: ${a}`);
  }
  if (!o.deployments) fail("missing --deployments <deployments-atlantic.json>");
  if (!o.userops) fail("missing --userops <signed-userops.json> (array of >= 4 signed v0.7 UserOps)");
  return o;
}

function userOpHash(op) {
  // NOTE: inner pack uses abi.encode (not encodePacked) — the EntryPoint's
  // getUserOpHash uses abi.encode; encodePacked gives a different hash
  // (found 2026-12-08: wrong hashes made receipt lookups never match).
  const pack = keccak256(
    encodeAbiParameters(
      parseAbiParameters("address, uint256, bytes32, bytes32, bytes32, uint256, bytes32, bytes32"),
      [op.sender, op.nonce, keccak256(op.initCode), keccak256(op.callData), op.accountGasLimits, op.preVerificationGas, op.gasFees, keccak256(op.paymasterAndData)]
    )
  );
  return keccak256(encodeAbiParameters(parseAbiParameters("bytes32, address, uint256"), [pack, ENTRYPOINT, BigInt(CHAIN_ID)]));
}

async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`);
  return j.result;
}

async function bundlerUp(url) {
  try {
    const eps = await rpc(url, "eth_supportedEntryPoints", []);
    return Array.isArray(eps) && eps.some((e) => e.toLowerCase() === ENTRYPOINT.toLowerCase());
  } catch { return false; }
}

/** Normalized (BigInt) op -> standard v0.7 JSON-RPC UserOp (all hex strings). */
function toRpcUserOp(op) {
  return {
    sender: op.sender,
    nonce: toHex(op.nonce),
    initCode: op.initCode,
    callData: op.callData,
    accountGasLimits: op.accountGasLimits,
    preVerificationGas: toHex(op.preVerificationGas),
    gasFees: op.gasFees,
    paymasterAndData: op.paymasterAndData,
    signature: op.signature,
  };
}

async function submitViaAlto(url, op) {
  const hash = await rpc(url, "eth_sendUserOperation", [toRpcUserOp(op), ENTRYPOINT]);
  // poll for the receipt (bundler indexes by userOpHash)
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const rcpt = await rpc(url, "eth_getUserOperationReceipt", [hash]).catch(() => null);
    if (rcpt) return { userOpHash: hash, txHash: rcpt.receipt.transactionHash, status: rcpt.receipt.status, blockNumber: rcpt.receipt.blockNumber };
  }
  return { userOpHash: hash, txHash: null, status: "receipt-timeout", blockNumber: null };
}

function submitViaRelayer(op) {
  const tmp = join(DIR, ".proof-op-tmp.json");
  writeFileSync(tmp, JSON.stringify(toRpcUserOp(op)));
  try {
    const out = execFileSync("node", [join(DIR, "relayer", "relay.mjs"), "--userop", tmp, "--send"], { encoding: "utf8", timeout: 120000 });
    const tx = (out.match(/submitted: (0x[0-9a-fA-F]{64})/) || [])[1] || null;
    const status = (out.match(/status: (0x[0-9a-f]+)/) || [])[1] || null;
    const block = (out.match(/block: (\d+)/) || [])[1] || null;
    return { userOpHash: userOpHash(op), txHash: tx, status, blockNumber: block ? Number(block) : null, via: "relayer" };
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const proof = {
    chainId: CHAIN_ID, entryPoint: ENTRYPOINT, explorer: EXPLORER,
    generatedAt: new Date().toISOString(), blocked: null,
    activationTx: opts.activationTx || null, control: null,
    sponsored: [], quotaRejection: null, balances: { before: {}, after: {} },
  };

  if (!existsSync(opts.deployments)) {
    proof.blocked = "contracts not deployed yet — no deployments-atlantic.json";
    console.log(`BLOCKED: ${proof.blocked}`);
    writeProof(opts.out, proof);
    return;
  }
  const dep = JSON.parse(readFileSync(opts.deployments, "utf8"));
  const paymaster = dep.paymaster || dep.QuotaPaymaster || dep.contracts?.QuotaPaymaster;
  const accountB = dep.accountB || dep.AccountB || dep.contracts?.AccountB;
  if (!paymaster || !isAddress(paymaster)) fail("deployments file has no paymaster address");
  if (!accountB || !isAddress(accountB)) fail("deployments file has no accountB address");
  proof.paymaster = paymaster;
  proof.accountB = accountB;
  proof.deployments = dep;

  const ops = JSON.parse(readFileSync(opts.userops, "utf8"));
  const rawList = Array.isArray(ops) ? ops : ops.userOps;
  if (!Array.isArray(rawList) || rawList.length < 4) {
    proof.blocked = `need >= 4 signed UserOps for the full proof (3 sponsored + 1 quota rejection); got ${Array.isArray(rawList) ? rawList.length : 0}`;
    console.log(`BLOCKED: ${proof.blocked}`);
    writeProof(opts.out, proof);
    return;
  }
  // Normalize packed-or-unpacked v0.7 UserOps into the packed struct
  // handleOps expects; also validates signatures are present.
  const list = rawList.map((o) => normalizeUserOp(o));
  // ops must be Account B's, in nonce order
  if (list.some((o) => o.sender?.toLowerCase() !== accountB.toLowerCase())) {
    fail("all UserOps must have sender == accountB from the deployments file");
  }

  const client = createPublicClient({ transport: http(RPC_URL) });
  const executor = JSON.parse(readFileSync(KEY_FILE, "utf8")).data[0].address;
  proof.executor = executor;

  async function snapshot() {
    const [bBal, depInfo, eBal] = await Promise.all([
      client.getBalance({ address: accountB }),
      client.readContract({ address: ENTRYPOINT, abi: ENTRYPOINT_ABI, functionName: "getDepositInfo", args: [paymaster] }),
      client.getBalance({ address: executor }),
    ]);
    return {
      accountB_PHRS: (Number(bBal) / 1e18).toString(),
      paymasterDeposit_PHRS: (Number(depInfo[0]) / 1e18).toString(),
      executor_PHRS: (Number(eBal) / 1e18).toString(),
    };
  }
  proof.balances.before = await snapshot();
  console.log("balances before:", JSON.stringify(proof.balances.before));

  // (b) CONTROL — same op, paymaster stripped, simulated against the EntryPoint.
  // Account B holds 0 PHRS, so an unsponsored op cannot pay its own gas.
  const controlOp = { ...list[0], paymasterAndData: "0x" };
  try {
    await client.call({
      to: ENTRYPOINT,
      data: encodeFunctionData({
        abi: ENTRYPOINT_ABI, functionName: "handleOps", args: [[controlOp], executor],
      }),
    });
    proof.control = { expected: "fail", actual: "UNEXPECTED SUCCESS — control op simulated OK without a paymaster" };
  } catch (e) {
    proof.control = { expected: "fail", actual: "failed as expected", reason: e?.shortMessage || e?.message || String(e) };
  }
  console.log("control:", JSON.stringify(proof.control));

  if (opts.dryRun) {
    proof.blocked = "dry-run: control + balances only, submits skipped";
    console.log("DRY-RUN done — no UserOp submitted.");
    writeProof(opts.out, proof);
    return;
  }

  // (c)+(d) submit through Alto if up, else the handleOps relayer.
  const altoUp = await bundlerUp(opts.bundlerUrl);
  let relayerBalance = 0n;
  if (!altoUp) {
    relayerBalance = await client.getBalance({ address: executor });
    if (relayerBalance === 0n) {
      proof.blocked = "bundler (Alto) not reachable AND relayer executor has 0 PHRS — fund the executor, then re-run";
      console.log(`BLOCKED: ${proof.blocked}`);
      writeProof(opts.out, proof);
      return;
    }
    console.log("Alto unreachable — falling back to handleOps relayer.");
  }

  async function submit(op, label) {
    try {
      const r = altoUp ? await submitViaAlto(opts.bundlerUrl, op) : submitViaRelayer(op);
      return { label, userOpHash: r.userOpHash, txHash: r.txHash, status: r.status, blockNumber: r.blockNumber,
        explorerUrl: r.txHash ? `${EXPLORER}/tx/${r.txHash}` : null, via: altoUp ? "alto" : "relayer" };
    } catch (e) {
      return { label, userOpHash: userOpHash(op), txHash: null, status: "rejected", error: e?.message || String(e), via: altoUp ? "alto" : "relayer" };
    }
  }

  for (let i = 0; i < 3; i++) {
    const r = await submit(list[i], `sponsored-${i + 1}`);
    proof.sponsored.push(r);
    console.log(`sponsored ${i + 1}:`, JSON.stringify(r));
  }
  // (d) 4th attempt in the same 24h window — the paymaster must reject it.
  const rej = await submit(list[3], "quota-attempt-4");
  proof.quotaRejection = {
    ...rej,
    expected: "rejected with QuotaExceeded (paymaster) or bundler validation rejection",
    acceptedAsProof: rej.status === "rejected" || rej.status === "0x0",
  };
  console.log("quota attempt 4:", JSON.stringify(proof.quotaRejection));

  proof.balances.after = await snapshot();
  console.log("balances after:", JSON.stringify(proof.balances.after));
  const bStayedZero = proof.balances.before.accountB_PHRS === "0" && proof.balances.after.accountB_PHRS === "0";
  proof.accountBStayedZeroPHRS = bStayedZero;
  console.log(`Account B stayed 0 PHRS: ${bStayedZero}`);
  writeProof(opts.out, proof);
}

function writeProof(path, proof) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(proof, null, 2));
  console.log(`proof written: ${path}`);
}

main().catch((e) => fail(e?.shortMessage || e?.message || String(e)));
