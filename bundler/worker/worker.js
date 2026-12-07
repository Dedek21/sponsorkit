/**
 * SponsorKit — public ERC-4337 bundler as a Cloudflare Worker.
 *
 * Port of `../relayer/bundler-shim.mjs` (the local handleOps shim that ran the
 * verified E2E proof) to a Cloudflare Worker, so the hosted frontend can send
 * sponsored UserOps gaslessly from any browser.
 *
 * Why a Worker: Cloudflare quick tunnels are blocked from this VM's egress
 * (api.trycloudflare.com returns 403 "Your request was blocked"), SSH tunnels
 * are reset by the egress proxy, and no public bundler supports Pharos
 * Atlantic. The Worker is the public endpoint: it speaks the bundler
 * JSON-RPC surface and submits signed UserOps via EntryPoint.handleOps from
 * the funded executor EOA, exactly like the local shim. The EntryPoint
 * refunds the executor from the paymaster deposit — the sponsorship path is
 * identical, only the submission mechanism differs.
 *
 * Executor key: Worker secret `EXECUTOR_PRIVATE_KEY` (set via the Cloudflare
 * API, never in this file, never in code or logs). See `set-secret.py`.
 *
 * Serves (JSON-RPC 2.0, POST /):
 *   eth_chainId, eth_supportedEntryPoints, web3_clientVersion,
 *   eth_estimateUserOperationGas  -> fixed tight limits (same as the shim),
 *   eth_sendUserOperation         -> handleOps submit, waits for receipt,
 *   eth_getUserOperationReceipt   -> in-memory fast path, else on-chain
 *                                    UserOperationEvent log lookup (stateless),
 *   eth_getUserOperationByHash    -> log lookup + handleOps calldata decode.
 * CORS is open (`*`) so the Vercel-hosted frontend can call it directly.
 *
 * Build: /tmp/wbuild esbuild --bundle --format=esm --platform=neutral
 * Deploy: python3 cf.py deploy <account_id> dist/worker.js sponsorkit-bundler
 *         + cf.py subdomain-enable <account_id> sponsorkit-bundler
 *         + set-secret.py  (EXECUTOR_PRIVATE_KEY)
 * URL: https://sponsorkit-bundler.dedek21.workers.dev/
 */
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  encodeAbiParameters,
  encodeFunctionData,
  decodeFunctionData,
  parseAbi,
  parseAbiParameters,
  isAddress,
  toHex,
  formatEther,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { normalizeUserOp, userOpHash } from "./userop-shared.mjs";

const RPC_URL = "https://atlantic.dplabs-internal.com";
const ENTRYPOINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const PAYMASTER = "0x42fde424cc5e28a1d8eaf50a1a5448205673509e";
const CHAIN_ID = 688689;
const EXPLORER = "https://atlantic.pharosscan.xyz";

const ESTIMATE = {
  preVerificationGas: "0x11170", // 70,000
  verificationGasLimit: "0x61a80", // 400,000 (account creation ~124k + validation)
  callGasLimit: "0x493e0", // 300,000 (increment ~58k)
  paymasterVerificationGasLimit: "0x186a0", // 100,000
  paymasterPostOpGasLimit: "0x3d090", // 250,000 (postOp needs 198,038 gas cold)
};

const ENTRYPOINT_ABI = parseAbi([
  "function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address payable beneficiary)",
]);
const PAYMASTER_ABI = parseAbi([
  "function validatePaymasterUserOp((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) userOp, bytes32 userOpHash, uint256 maxCost) returns (bytes context, uint256 validationData)",
]);

const USEROP_EVENT_TOPIC = keccak256(
  "UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)"
);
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

const CHAIN = {
  id: CHAIN_ID,
  name: "Pharos Atlantic Testnet",
  nativeCurrency: { name: "PHRS", symbol: "PHRS", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
};

const receipts = new Map(); // userOpHash -> 4337 receipt (isolate-reuse fast path)
const userOps = new Map(); // userOpHash -> normalized op

function decodeRevertReason(data) {
  if (!data || typeof data !== "string" || data === "0x") return null;
  const sel = data.slice(0, 10).toLowerCase();
  const name = SELECTOR_TO_NAME[sel];
  const byteAt = (byteOff, lenBytes) =>
    data.slice(10 + byteOff * 2, 10 + (byteOff + lenBytes) * 2);
  const wordAt = (byteOff) => BigInt("0x" + byteAt(byteOff, 32));
  const hexToBytes = (hex) => {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  };
  const readString = (byteOff) => {
    const len = Number(wordAt(byteOff));
    return new TextDecoder().decode(hexToBytes(byteAt(byteOff + 32, len)));
  };
  if (name === "FailedOp") {
    try {
      const reasonOff = Number(wordAt(32));
      return `FailedOp: ${readString(reasonOff)}`;
    } catch {
      return "FailedOp (unparsable)";
    }
  }
  if (name === "FailedOpWithRevert") {
    try {
      const reasonOff = Number(wordAt(32));
      const revertOff = Number(wordAt(64));
      const reason = readString(reasonOff);
      const revertLen = Number(wordAt(revertOff));
      const revertData = "0x" + byteAt(revertOff + 32, revertLen);
      const inner = decodeRevertReason(revertData);
      return `FailedOpWithRevert: ${reason} / inner: ${inner || revertData.slice(0, 66)}`;
    } catch {
      return "FailedOpWithRevert (unparsable)";
    }
  }
  if (!name) return `unknown revert ${data.slice(0, 66)}`;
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
  } catch {
    return name;
  }
}

async function rawEthCall(from, to, data, gas = "0x200000") {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_call",
      params: [{ from, to, data, gas }, "latest"],
    }),
  });
  return res.json();
}

function getClients(env) {
  const pk = env.EXECUTOR_PRIVATE_KEY;
  if (!pk) throw new Error("bundler misconfigured: EXECUTOR_PRIVATE_KEY secret not set");
  const relayer = privateKeyToAccount(pk);
  const publicClient = createPublicClient({ chain: CHAIN, transport: http(RPC_URL) });
  const walletClient = createWalletClient({
    chain: CHAIN,
    transport: http(RPC_URL),
    account: relayer,
  });
  return { relayer, publicClient, walletClient };
}

async function diagnosePaymaster(env, op, hash) {
  try {
    const { publicClient } = getClients(env);
    const verGas = BigInt(op.accountGasLimits) >> 128n;
    const callGas = BigInt(op.accountGasLimits) & ((1n << 128n) - 1n);
    const maxFee = BigInt(op.gasFees) & ((1n << 128n) - 1n);
    let pmVal = 0n,
      pmPost = 0n;
    if (op.paymasterAndData.length >= 2 + 40 + 32 + 32) {
      pmVal = BigInt("0x" + op.paymasterAndData.slice(2 + 40, 2 + 40 + 32));
      pmPost = BigInt("0x" + op.paymasterAndData.slice(2 + 40 + 32, 2 + 40 + 64));
    }
    const maxCost = (verGas + callGas + op.preVerificationGas + pmVal + pmPost) * maxFee;
    const paymaster = "0x" + op.paymasterAndData.slice(2, 42);
    const data = encodeFunctionData({
      abi: PAYMASTER_ABI,
      functionName: "validatePaymasterUserOp",
      args: [op, hash, maxCost],
    });
    const j = await rawEthCall(ENTRYPOINT, paymaster, data);
    if (!j.error)
      return "paymaster simulation SUCCEEDED (revert came from elsewhere — account validation or execution)";
    return `paymaster willPay reverted: ${decodeRevertReason(j.error.data) || j.error.message || "unknown"}`;
  } catch (e) {
    return `paymaster diagnosis failed: ${(e?.message || String(e)).slice(0, 200)}`;
  }
}

async function diagnoseHandleOps(env, op) {
  try {
    const { relayer } = getClients(env);
    const data = encodeFunctionData({
      abi: ENTRYPOINT_ABI,
      functionName: "handleOps",
      args: [[op], relayer.address],
    });
    const j = await rawEthCall(relayer.address, ENTRYPOINT, data);
    if (!j.error) return "handleOps simulation SUCCEEDED";
    return `handleOps simulation reverted: ${decodeRevertReason(j.error.data) || j.error.message || "unknown"}`;
  } catch (e) {
    return `handleOps diagnosis failed: ${(e?.message || String(e)).slice(0, 200)}`;
  }
}

function build4337Receipt(hash, op, receipt) {
  let actualGasUsed = "0",
    actualGasCost = "0",
    success = true;
  for (const l of receipt.logs) {
    if (
      l.address.toLowerCase() === ENTRYPOINT.toLowerCase() &&
      l.topics[0] === USEROP_EVENT_TOPIC &&
      l.topics[1]?.toLowerCase() === hash.toLowerCase()
    ) {
      const d = l.data.slice(2);
      success = BigInt("0x" + d.slice(64, 128)) === 1n;
      actualGasCost = BigInt("0x" + d.slice(128, 192)).toString();
      actualGasUsed = BigInt("0x" + d.slice(192, 256)).toString();
    }
  }
  return {
    userOpHash: hash,
    entryPoint: ENTRYPOINT,
    sender: op.sender,
    nonce: toHex(op.nonce),
    actualGasUsed,
    actualGasCost,
    success,
    logs: receipt.logs.map((l) => ({
      address: l.address,
      topics: l.topics,
      data: l.data,
      blockNumber: toHex(l.blockNumber),
      transactionHash: l.transactionHash,
      transactionIndex: toHex(l.transactionIndex),
      blockHash: l.blockHash,
      logIndex: toHex(l.logIndex),
      removed: l.removed,
    })),
    receipt: {
      transactionHash: receipt.transactionHash,
      transactionIndex: toHex(receipt.transactionIndex),
      blockHash: receipt.blockHash,
      blockNumber: toHex(receipt.blockNumber),
      from: receipt.from,
      to: receipt.to,
      cumulativeGasUsed: receipt.cumulativeGasUsed.toString(),
      gasUsed: receipt.gasUsed.toString(),
      logsBloom: receipt.logsBloom,
      status: receipt.status,
      type: receipt.type,
    },
  };
}

async function lookupReceipt(env, hash) {
  const hit = receipts.get(hash);
  if (hit) return hit;
  const { publicClient } = getClients(env);
  const found = await lookupOp(env, hash);
  if (!found) return null;
  const receipt = await publicClient.getTransactionReceipt({ hash: found.txHash });
  const r4337 = build4337Receipt(hash, found.op, receipt);
  receipts.set(hash, r4337);
  return r4337;
}

async function fetchLogsChunk(fromBlock, toBlock, hash) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getLogs",
      params: [
        {
          address: ENTRYPOINT,
          topics: [USEROP_EVENT_TOPIC, hash],
          fromBlock: toHex(fromBlock),
          toBlock: toHex(toBlock),
        },
      ],
    }),
  });
  const j = await res.json();
  if (j.error) throw new Error(j.error.message || "eth_getLogs failed");
  return j.result || [];
}

async function findOpLogs(publicClient, hash) {
  // The Atlantic RPC caps eth_getLogs ranges at 1,000 blocks and rejects
  // 'earliest' for this filter, so scan backwards in 1,000-block chunks.
  // Capped at 10 chunks (≈10k blocks of lookback): a Worker invocation is
  // limited to 50 subrequests, and a reverted bundle emits NO
  // UserOperationEvent, so an unbounded scan would burn the budget and
  // still find nothing. Raw fetch is used because viem's getLogs dropped
  // the topic filter on this RPC.
  const latest = await publicClient.getBlockNumber();
  const CHUNK = 1000n;
  const MAX_CHUNKS = 10;
  for (let i = 0; i < MAX_CHUNKS; i++) {
    const to = latest - BigInt(i) * CHUNK;
    if (to < 0n) break;
    const from = to - (CHUNK - 1n) > 0n ? to - (CHUNK - 1n) : 0n;
    const logs = await fetchLogsChunk(from, to, hash);
    if (logs.length) return logs;
    if (from === 0n) break;
    // Space chunk calls out: the RPC rate-limits bursts ("cu limit exceeded").
    await new Promise((r) => setTimeout(r, 250));
  }
  return [];
}

async function lookupOp(env, hash) {
  const hit = userOps.get(hash);
  if (hit) return { op: hit, txHash: null, blockNumber: null, blockHash: null };
  const { publicClient } = getClients(env);
  const logs = await findOpLogs(publicClient, hash);
  if (!logs.length) return null;
  const txHash = logs[0].transactionHash;
  const tx = await publicClient.getTransaction({ hash: txHash });
  try {
    const decoded = decodeFunctionData({
      abi: ENTRYPOINT_ABI,
      functionName: "handleOps",
      data: tx.input,
    });
    const ops = decoded.args[0];
    for (const op of ops) {
      if (userOpHash(op) === hash) {
        userOps.set(hash, op);
        return { op, txHash, blockNumber: tx.blockNumber, blockHash: tx.blockHash };
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function submitUserOp(env, rawOp) {
  const { relayer, publicClient, walletClient } = getClients(env);
  const op = normalizeUserOp(rawOp);
  const hash = userOpHash(op);
  // Bundle gas must cover the op's DECLARED gas limits, not just the
  // estimated actual usage: the EntryPoint reverts AA95 ("out of gas") if
  // the bundle tx does not carry enough gas to honor the op's verification +
  // call + preVerification + paymaster limits (proven 2026-12-08: a 497k-limit
  // bundle for a 1.12M-limit op reverted AA95 at 191,300 gas, while the
  // eth_call simulation with a 2M gas cap succeeded — that is also why the
  // earlier "JSON is not a valid request object" diagnosis was misleading:
  // the 1.5M fixed limit was actually correct for the op, only unaffordable
  // at the then-balance 0.00297206 PHRS; the executor is now topped up to
  // 0.01293 PHRS, so a ~1.27M-limit tx at 2 gwei = 0.00254 PHRS fits).
  // The RPC requires balance >= gasLimit * maxFeePerGas at submission.
  const data = encodeFunctionData({
    abi: ENTRYPOINT_ABI, functionName: "handleOps", args: [[op], relayer.address],
  });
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
  let txHash;
  try {
    txHash = await walletClient.writeContract({
      address: ENTRYPOINT,
      abi: ENTRYPOINT_ABI,
      functionName: "handleOps",
      args: [[op], relayer.address],
      gas: gasLimit,
      maxFeePerGas: 2000000000n,
      maxPriorityFeePerGas: 1000000000n,
    });
  } catch (e) {
    const diagnosis = await diagnoseHandleOps(env, op);
    const pmDiagnosis = await diagnosePaymaster(env, op, hash);
    const msg = `handleOps submit failed: ${(e?.shortMessage || e?.message || String(e)).slice(0, 300)} | ${diagnosis} | ${pmDiagnosis}`;
    const err = new Error(msg);
    err.code = -32000;
    throw err;
  }
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") {
    const diagnosis = await diagnoseHandleOps(env, op);
    const pmDiagnosis = await diagnosePaymaster(env, op, hash);
    const msg = `handleOps tx ${txHash} REVERTED on-chain (block ${receipt.blockNumber}, gasUsed ${receipt.gasUsed}) | ${diagnosis} | ${pmDiagnosis} | explorer ${EXPLORER}/tx/${txHash}`;
    const err = new Error(msg);
    err.code = -32000;
    err.txHash = txHash;
    throw err;
  }
  const r4337 = build4337Receipt(hash, op, receipt);
  receipts.set(hash, r4337);
  userOps.set(hash, op);
  return hash;
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, authorization",
    "Access-Control-Max-Age": "86400",
  };
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    if (request.method === "GET") {
      // Liveness probe (not a bundler method): report chain + executor.
      try {
        const { relayer, publicClient } = getClients(env);
        const balance = await publicClient.getBalance({ address: relayer.address });
        return jsonResponse({
          ok: true,
          service: "SponsorKit-bundler-worker/1.0",
          chainId: CHAIN_ID,
          entryPoint: ENTRYPOINT,
          paymaster: PAYMASTER,
          executor: relayer.address,
          executorBalancePhRS: formatEther(balance),
        });
      } catch (e) {
        return jsonResponse({ ok: false, error: String(e?.message || e) }, 500);
      }
    }
    if (request.method !== "POST") {
      return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "POST JSON-RPC only" } }, 405);
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    }
    const { id, method, params } = body || {};
    const ok = (result) => jsonResponse({ jsonrpc: "2.0", id, result });
    const err = (code, message, data) =>
      jsonResponse({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
    try {
      switch (method) {
        case "eth_chainId":
          return ok(toHex(CHAIN_ID));
        case "eth_supportedEntryPoints":
          return ok([ENTRYPOINT]);
        case "web3_clientVersion":
          return ok("SponsorKit-bundler-worker/1.0");
        case "eth_estimateUserOperationGas":
          return ok({ ...ESTIMATE });
        case "eth_sendUserOperation": {
          const hash = await submitUserOp(env, params[0]);
          return ok(hash);
        }
        case "eth_getUserOperationReceipt": {
          const r = await lookupReceipt(env, params[0]);
          return ok(r);
        }
        case "eth_getUserOperationByHash": {
          const found = await lookupOp(env, params[0]);
          if (!found) return ok(null);
          const op = found.op;
          return ok({
            userOpHash: params[0],
            sender: op.sender,
            nonce: toHex(op.nonce),
            initCode: op.initCode,
            callData: op.callData,
            accountGasLimits: op.accountGasLimits,
            preVerificationGas: toHex(op.preVerificationGas),
            gasFees: op.gasFees,
            paymasterAndData: op.paymasterAndData,
            signature: op.signature,
            entryPoint: ENTRYPOINT,
            blockNumber: found.blockNumber !== null && found.blockNumber !== undefined ? toHex(found.blockNumber) : null,
            blockHash: found.blockHash || null,
            transactionHash: found.txHash || null,
          });
        }
        default:
          return err(-32601, `method not supported by SponsorKit bundler worker: ${method}`);
      }
    } catch (e) {
      return err(e.code || -32000, e.message || String(e), e.txHash ? { txHash: e.txHash } : undefined);
    }
  },
};
