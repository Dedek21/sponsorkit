#!/usr/bin/env node
/**
 * SponsorKit — minimal ERC-4337 bundler shim (Alto fallback) for Pharos Atlantic.
 *
 * WHY THIS EXISTS: Pimlico Alto needs its EntryPointSimulations V7 contract
 * deployed before it can estimate UserOps. That deploy is a ~5.6M-gas CREATE2
 * (~0.0056 PHRS) and the Atlantic RPC rejects the ~41 KB raw tx
 * ("JSON is not a valid request object" — payload-size limit; the smaller
 * 29 KB PimlicoSimulations deploy went through fine). The official alternate
 * RPCs are dead (drpc paywalled, cosmostation empty), so the simulations
 * contract cannot be deployed from here. This shim is the documented
 * handleOps-relayer fallback (bundler/README.md §2): it speaks the three
 * bundler JSON-RPC methods the proof runner needs and submits signed
 * UserOps via EntryPoint.handleOps from the funded executor EOA. The
 * EntryPoint refunds the executor from the paymaster deposit, exactly as
 * with a real bundler — the sponsorship path is identical, only the
 * submission mechanism differs.
 *
 * Serves (JSON-RPC 2.0, POST /):
 *   eth_chainId, eth_supportedEntryPoints,
 *   eth_estimateUserOperationGas  -> fixed tight limits (measured: account
 *     creation ~124k gas, increment ~58k; limits leave 2-3x headroom while
 *     keeping paymaster maxCost << daily gas cap 0.005 PHRS),
 *   eth_sendUserOperation         -> handleOps submit, waits for receipt,
 *     stores it for eth_getUserOperationReceipt,
 *   eth_getUserOperationReceipt / eth_getUserOperationByHash
 *
 * On a reverted op (pre-activation control, 4th quota attempt) the submit
 * throws a JSON-RPC error whose message includes the EXACT paymaster reason,
 * decoded by simulating validatePaymasterUserOp via eth_call with
 * from=EntryPoint (the paymaster is onlyEntryPoint-gated, so a direct call
 * must impersonate the EntryPoint — eth_call allows that).
 *
 * Usage: node bundler-shim.mjs [--port 3000]
 * Key: ../executor-key.json (mode 600), never printed.
 * Receipts are also appended to ../bundler/shim-receipts.json.
 */
import { createPublicClient, createWalletClient, http, keccak256, encodeFunctionData, parseAbi, toHex, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { normalizeUserOp, userOpHash } from "./relay.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
const RPC_URL = process.env.RPC_URL || "https://atlantic.dplabs-internal.com";
const ENTRYPOINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const CHAIN_ID = 688689;
const EXPLORER = "https://atlantic.pharosscan.xyz";
const KEY_FILE = join(DIR, "..", "executor-key.json");
const RECEIPTS_FILE = join(DIR, "..", "shim-receipts.json");
const PORT = Number(process.argv[process.argv.indexOf("--port") + 1] || 3000);

// Fixed estimation (see header): tight enough that paymaster maxCost stays
// << 0.005 PHRS daily gas cap, loose enough for account creation + execution.
const ESTIMATE = {
  preVerificationGas: "0x11170", // 70,000
  verificationGasLimit: "0x61a80", // 400,000 (account creation ~124k + validation)
  callGasLimit: "0x493e0", // 300,000 (increment ~58k)
  paymasterVerificationGasLimit: "0x186a0", // 100,000
  paymasterPostOpGasLimit: "0x3d090", // 250,000 (postOp needs 198,038 gas cold — see run-proof.mjs note)
};

const ENTRYPOINT_ABI = parseAbi([
  "function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address payable beneficiary)",
]);
const PAYMASTER_ABI = parseAbi([
  "function validatePaymasterUserOp((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) userOp, bytes32 userOpHash, uint256 maxCost) returns (bytes context, uint256 validationData)",
]);

const USEROP_EVENT_TOPIC = keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)");
const ERROR_SELECTORS = {
  NotActivated: "NotActivated(address)",
  QuotaExceeded: "QuotaExceeded(address,uint256,uint256)",
  DailyGasCapExceeded: "DailyGasCapExceeded(address,uint256,uint256,uint256)",
  GlobalBudgetExceeded: "GlobalBudgetExceeded(uint256,uint256,uint256)",
  TargetNotAllowed: "TargetNotAllowed(address)",
  FailedOp: "FailedOp(uint256,string)",
  FailedOpWithRevert: "FailedOpWithRevert(uint256,string,bytes)",
};

function selector(sig) {
  return keccak256(new TextEncoder().encode(sig)).slice(0, 10);
}
const SELECTOR_TO_NAME = Object.fromEntries(
  Object.entries(ERROR_SELECTORS).map(([name, sig]) => [selector(sig), name])
);

const log = (...a) => {
  const line = `[${new Date().toISOString()}] ${a.join(" ")}`;
  console.log(line);
  try { appendFileSync(join(DIR, "..", "shim.log"), line + "\n"); } catch {}
};

function fail(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

const rawKey = JSON.parse(readFileSync(KEY_FILE, "utf8"));
const pk = rawKey?.data?.[0]?.private_key || rawKey?.private_key || rawKey?.privateKey;
if (!pk) fail("could not read executor private key");
const relayer = privateKeyToAccount(pk);
const chain = { id: CHAIN_ID, name: "Pharos Atlantic Testnet", nativeCurrency: { name: "PHRS", symbol: "PHRS", decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } };
const publicClient = createPublicClient({ chain, transport: http(RPC_URL) });
const walletClient = createWalletClient({ chain, transport: http(RPC_URL), account: relayer });

const receipts = new Map(); // userOpHash -> 4337 receipt
const userOps = new Map(); // userOpHash -> normalized op
if (existsSync(RECEIPTS_FILE)) {
  try {
    for (const r of JSON.parse(readFileSync(RECEIPTS_FILE, "utf8"))) receipts.set(r.userOpHash, r);
  } catch {}
}
function persistReceipts() {
  writeFileSync(RECEIPTS_FILE, JSON.stringify([...receipts.values()], null, 2) + "\n");
}

/** Decode a paymaster/EntryPoint custom-error revert blob into a readable reason. */
function decodeRevertReason(data) {
  if (!data || typeof data !== "string" || data === "0x") return null;
  const sel = data.slice(0, 10).toLowerCase();
  const name = SELECTOR_TO_NAME[sel];
  // Helpers: slice the hex blob by BYTE offset (2 hex chars per byte).
  const byteAt = (byteOff, lenBytes) => data.slice(10 + byteOff * 2, 10 + (byteOff + lenBytes) * 2);
  const wordAt = (byteOff) => BigInt("0x" + byteAt(byteOff, 32));
  const readString = (byteOff) => {
    const len = Number(wordAt(byteOff));
    return Buffer.from(byteAt(byteOff + 32, len), "hex").toString("utf8");
  };
  if (name === "FailedOp") {
    // FailedOp(uint256 opIndex, string reason)
    try {
      const reasonOff = Number(wordAt(32));
      return `FailedOp: ${readString(reasonOff)}`;
    } catch { return "FailedOp (unparsable)"; }
  }
  if (name === "FailedOpWithRevert") {
    // FailedOpWithRevert(uint256 opIndex, string reason, bytes revertData)
    try {
      const reasonOff = Number(wordAt(32));
      const revertOff = Number(wordAt(64));
      const reason = readString(reasonOff);
      const revertLen = Number(wordAt(revertOff));
      const revertData = "0x" + byteAt(revertOff + 32, revertLen);
      const inner = decodeRevertReason(revertData);
      return `FailedOpWithRevert: ${reason} / inner: ${inner || revertData.slice(0, 66)}`;
    } catch { return "FailedOpWithRevert (unparsable)"; }
  }
  if (!name) return `unknown revert ${data.slice(0, 66)}`;
  // Single/multi-arg custom errors: render the arg words readably.
  try {
    const args = data.slice(10);
    const words = [];
    for (let i = 0; i + 64 <= args.length; i += 64) words.push(args.slice(i, i + 64));
    const rendered = words.map((w) => {
      const v = BigInt("0x" + w);
      if (w.startsWith("000000000000000000000000") && v !== 0n) return "0x" + w.slice(24);
      return v.toString();
    });
    return `${name}(${rendered.join(", ")})`;
  } catch { return name; }
}

/** Raw eth_call (bypasses viem error shaping — the Atlantic RPC DOES return
 *  revert data in error.data, viem's shortMessage just hides it). */
async function rawEthCall(from, to, data, gas = "0x200000") {
  const res = await fetch(RPC_URL, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ from, to, data, gas }, "latest"] }),
  });
  return res.json();
}

/** Simulate the paymaster willPay decision to get the EXACT revert reason. */
async function diagnosePaymaster(op, hash) {
  try {
    const verGas = BigInt(op.accountGasLimits) >> 128n;
    const callGas = BigInt(op.accountGasLimits) & ((1n << 128n) - 1n);
    const maxFee = BigInt(op.gasFees) & ((1n << 128n) - 1n);
    let pmVal = 0n, pmPost = 0n;
    if (op.paymasterAndData.length >= 2 + 40 + 32 + 32) {
      pmVal = BigInt("0x" + op.paymasterAndData.slice(2 + 40, 2 + 40 + 32));
      pmPost = BigInt("0x" + op.paymasterAndData.slice(2 + 40 + 32, 2 + 40 + 64));
    }
    const maxCost = (verGas + callGas + op.preVerificationGas + pmVal + pmPost) * maxFee;
    const paymaster = "0x" + op.paymasterAndData.slice(2, 42);
    const data = encodeFunctionData({
      abi: PAYMASTER_ABI, functionName: "validatePaymasterUserOp",
      args: [op, hash, maxCost],
    });
    const j = await rawEthCall(ENTRYPOINT, paymaster, data);
    if (!j.error) return "paymaster simulation SUCCEEDED (revert came from elsewhere — account validation or execution)";
    return `paymaster willPay reverted: ${decodeRevertReason(j.error.data) || j.error.message || "unknown"}`;
  } catch (e) {
    return `paymaster diagnosis failed: ${(e?.message || String(e)).slice(0, 200)}`;
  }
}

/** Simulate the whole handleOps via eth_call and decode the exact revert. */
async function diagnoseHandleOps(op) {
  try {
    const data = encodeFunctionData({
      abi: ENTRYPOINT_ABI, functionName: "handleOps", args: [[op], relayer.address],
    });
    const j = await rawEthCall(relayer.address, ENTRYPOINT, data);
    if (!j.error) return "handleOps simulation SUCCEEDED";
    return `handleOps simulation reverted: ${decodeRevertReason(j.error.data) || j.error.message || "unknown"}`;
  } catch (e) {
    return `handleOps diagnosis failed: ${(e?.message || String(e)).slice(0, 200)}`;
  }
}

async function submitUserOp(rawOp) {
  const op = normalizeUserOp(rawOp);
  const hash = userOpHash(op);
  const data = encodeFunctionData({
    abi: ENTRYPOINT_ABI, functionName: "handleOps", args: [[op], relayer.address],
  });
  log(`submit ${hash} sender=${op.sender} nonce=${op.nonce}`);
  // Bundle gas must cover the op's DECLARED gas limits, not just the
  // estimated actual usage: the EntryPoint reverts AA95 ("out of gas") if
  // the bundle tx does not carry enough gas to honor the op's verification +
  // call + preVerification + paymaster limits (proven 2026-12-08: a 497k-limit
  // bundle for a 1.12M-limit op reverted AA95 at 191,300 gas, while the
  // eth_call simulation with a 2M gas cap succeeded). The RPC also requires
  // balance >= gasLimit * maxFeePerGas at submission (executor topped up to
  // 0.01293 PHRS 2026-12-08; a ~1.27M-limit tx at 2 gwei = 0.00254 PHRS fits).
  const verGas = BigInt(op.accountGasLimits) >> 128n;
  const callGas = BigInt(op.accountGasLimits) & ((1n << 128n) - 1n);
  let pmVer = 0n, pmPost = 0n;
  if (op.paymasterAndData.length >= 2 + 40 + 32 + 32) {
    pmVer = BigInt("0x" + op.paymasterAndData.slice(2 + 40, 2 + 40 + 32));
    pmPost = BigInt("0x" + op.paymasterAndData.slice(2 + 40 + 32, 2 + 40 + 64));
  }
  const opTotal = verGas + callGas + op.preVerificationGas + pmVer + pmPost;
  let gasLimit = opTotal + 150000n; // op limits + handleOps overhead
  try {
    const est = await publicClient.estimateGas({ account: relayer.address, to: ENTRYPOINT, data });
    const estLimit = (est * 120n) / 100n + 50000n;
    if (estLimit > gasLimit) gasLimit = estLimit;
  } catch {
    /* keep the op-total limit */
  }
  log(`bundle gas limit ${gasLimit} (op total ${opTotal})`);
  let txHash;
  try {
    txHash = await walletClient.writeContract({
      address: ENTRYPOINT, abi: ENTRYPOINT_ABI, functionName: "handleOps",
      args: [[op], relayer.address],
      gas: gasLimit, maxFeePerGas: 2000000000n, maxPriorityFeePerGas: 1000000000n,
    });
  } catch (e) {
    const diagnosis = await diagnoseHandleOps(op);
    const pmDiagnosis = await diagnosePaymaster(op, hash);
    const msg = `handleOps submit failed: ${(e?.shortMessage || e?.message || String(e)).slice(0, 300)} | ${diagnosis} | ${pmDiagnosis}`;
    log(`REJECTED ${hash}: ${msg}`);
    const err = new Error(msg);
    err.code = -32000;
    throw err;
  }
  log(`bundle tx ${txHash} for ${hash}`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") {
    const diagnosis = await diagnoseHandleOps(op);
    const pmDiagnosis = await diagnosePaymaster(op, hash);
    const msg = `handleOps tx ${txHash} REVERTED on-chain (block ${receipt.blockNumber}, gasUsed ${receipt.gasUsed}) | ${diagnosis} | ${pmDiagnosis} | explorer ${EXPLORER}/tx/${txHash}`;
    log(`REVERTED ${hash}: ${msg}`);
    const err = new Error(msg);
    err.code = -32000;
    err.txHash = txHash;
    throw err;
  }
  // Decode UserOperationEvent for actual gas + success.
  let actualGasUsed = "0", actualGasCost = "0", success = true;
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() === ENTRYPOINT.toLowerCase() && l.topics[0] === USEROP_EVENT_TOPIC && l.topics[1]?.toLowerCase() === hash.toLowerCase()) {
      const d = l.data.slice(2);
      success = BigInt("0x" + d.slice(64, 128)) === 1n;
      actualGasCost = BigInt("0x" + d.slice(128, 192)).toString();
      actualGasUsed = BigInt("0x" + d.slice(192, 256)).toString();
    }
  }
  const r4337 = {
    userOpHash: hash,
    entryPoint: ENTRYPOINT,
    sender: op.sender,
    nonce: toHex(op.nonce),
    actualGasUsed,
    actualGasCost,
    success,
    logs: receipt.logs.map((l) => ({
      address: l.address, topics: l.topics, data: l.data,
      blockNumber: toHex(l.blockNumber), transactionHash: l.transactionHash,
      transactionIndex: toHex(l.transactionIndex), blockHash: l.blockHash,
      logIndex: toHex(l.logIndex), removed: l.removed,
    })),
    receipt: {
      transactionHash: receipt.transactionHash,
      transactionIndex: toHex(receipt.transactionIndex),
      blockHash: receipt.blockHash,
      blockNumber: toHex(receipt.blockNumber),
      from: receipt.from, to: receipt.to,
      cumulativeGasUsed: receipt.cumulativeGasUsed.toString(),
      gasUsed: receipt.gasUsed.toString(),
      logsBloom: receipt.logsBloom, status: receipt.status,
      type: receipt.type,
    },
  };
  receipts.set(hash, r4337);
  userOps.set(hash, op);
  persistReceipts();
  log(`mined ${hash} in tx ${txHash} block ${receipt.blockNumber} success=${success} actualGasUsed=${actualGasUsed} actualGasCost=${actualGasCost} wei (${formatEther(BigInt(actualGasCost))} PHRS)`);
  return hash;
}

const server = createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  let body;
  try {
    body = JSON.parse(await new Promise((resolve, reject) => {
      let d = ""; req.on("data", (c) => (d += c)); req.on("end", () => resolve(d)); req.on("error", reject);
    }));
  } catch {
    res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
    return;
  }
  const { id, method, params } = body;
  const ok = (result) => res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const err = (code, message, data) => res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } }));
  try {
    switch (method) {
      case "eth_chainId": return ok(toHex(CHAIN_ID));
      case "eth_supportedEntryPoints": return ok([ENTRYPOINT]);
      case "web3_clientVersion": return ok("SponsorKit-bundler-shim/1.0");
      case "eth_estimateUserOperationGas": {
        log(`estimate for ${params?.[0]?.sender}`);
        return ok({ ...ESTIMATE });
      }
      case "eth_sendUserOperation": {
        const hash = await submitUserOp(params[0]);
        return ok(hash);
      }
      case "eth_getUserOperationReceipt": {
        return ok(receipts.get(params[0]) || null);
      }
      case "eth_getUserOperationByHash": {
        const r = receipts.get(params[0]);
        if (!r) return ok(null);
        return ok({ userOpHash: r.userOpHash, sender: r.sender, nonce: r.nonce, entryPoint: ENTRYPOINT, callData: userOps.get(params[0])?.callData || "0x" });
      }
      default:
        return err(-32601, `method not supported by SponsorKit shim: ${method}`);
    }
  } catch (e) {
    return err(e.code || -32000, e.message || String(e), e.txHash ? { txHash: e.txHash } : undefined);
  }
});

const bal = await publicClient.getBalance({ address: relayer.address });
server.listen(PORT, () => {
  log(`SponsorKit bundler shim listening on http://127.0.0.1:${PORT}`);
  log(`relayer/executor: ${relayer.address} balance ${formatEther(bal)} PHRS`);
  log(`entryPoint: ${ENTRYPOINT} chainId: ${CHAIN_ID}`);
});
