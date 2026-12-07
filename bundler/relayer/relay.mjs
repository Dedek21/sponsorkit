#!/usr/bin/env node
/**
 * SponsorKit fallback relayer — minimal handleOps submitter for Pharos Atlantic.
 *
 * If Pimlico Alto cannot run on this chain, this script fronts a signed
 * EntryPoint v0.7 UserOperation directly: it calls
 * EntryPoint.handleOps([userOp], beneficiary) from the relayer EOA, which
 * pays gas up front; the EntryPoint refunds the relayer from the paymaster's
 * deposit (that's how 4337 sponsorship works — no per-user gas needed).
 *
 * Usage:
 *   node relay.mjs --userop <userop.json> [--dry-run] [--simulate] [--send]
 *   node relay.mjs --serve [--port 3001]        # tiny HTTP endpoint
 *
 * Modes:
 *   --dry-run   (default) Build + print handleOps calldata. No RPC calls,
 *               no funds needed. Validates the UserOp shape first.
 *   --simulate  Dry-run + eth_call the calldata against Atlantic to surface
 *               a revert reason before spending gas.
 *   --send      Actually submit handleOps from the relayer key and wait for
 *               the receipt. Requires a funded relayer EOA.
 *   --serve     POST /relay { userOp } -> { userOpHash, txHash, explorerUrl }
 *               GET  /health -> { ok, chainId, relayer, balance }
 *
 * The relayer key is read from ../executor-key.json (mode 600) at runtime.
 * It is NEVER printed or written anywhere else.
 *
 * UserOp JSON: EntryPoint v0.7 packed format (as produced by permissionless /
 * viem account-abstraction), OR the unpacked variant, OR the v0.8 decomposed
 * format permissionless 0.5.x sends on the wire (factory/factoryData,
 * paymaster/paymasterData + separate paymaster gas limits). All are accepted
 * and normalized to the v0.7 packed struct before submission:
 *   packed:   { sender, nonce, initCode, callData, accountGasLimits,
 *               preVerificationGas, gasFees, paymasterAndData, signature }
 *   unpacked: { sender, nonce, initCode, callData, verificationGasLimit,
 *               callGasLimit, preVerificationGas, maxFeePerGas,
 *               maxPriorityFeePerGas, paymasterAndData, signature }
 *   v0.8:     { sender, nonce, factory, factoryData, callData,
 *               verificationGasLimit, callGasLimit, preVerificationGas,
 *               maxFeePerGas, maxPriorityFeePerGas, paymaster, paymasterData,
 *               paymasterVerificationGasLimit, paymasterPostOpGasLimit,
 *               signature }
 * Hex strings may be "0x..." or bare numbers as decimal strings.
 */
import { createPublicClient, createWalletClient, http, keccak256, encodeAbiParameters, encodePacked, encodeFunctionData, parseAbi, parseAbiParameters, isAddress, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const RPC_URL = process.env.RPC_URL || "https://atlantic.dplabs-internal.com";
const ENTRYPOINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const CHAIN_ID = 688689;
const EXPLORER = "https://atlantic.pharosscan.xyz";
const KEY_FILE = process.env.KEY_FILE || join(dirname(fileURLToPath(import.meta.url)), "..", "executor-key.json");

const ENTRYPOINT_ABI = parseAbi([
  "function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address payable beneficiary)",
  "function getUserOpHash((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) op) view returns (bytes32)",
  "function getNonce(address sender, uint192 key) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
]);

function fail(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

function toBig(v, name) {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(v);
  if (typeof v === "string") return v.startsWith("0x") ? BigInt(v) : BigInt(v);
  fail(`field ${name} has unsupported type ${typeof v}`);
}

function isHex(s) {
  return typeof s === "string" && /^0x[0-9a-fA-F]*$/.test(s) && s.length % 2 === 0;
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** Normalize packed or unpacked v0.7 UserOp JSON (or the v0.8 decomposed
 *  format permissionless 0.5.x sends) into the v0.7 packed struct.
 *  v0.8 -> v0.7: initCode = factory ++ factoryData; paymasterAndData =
 *  paymaster ++ verificationGas(16B) ++ postOpGas(16B) ++ paymasterData.
 *  The conversion must be exact — the owner signs the v0.7 packed hash. */
export function normalizeUserOp(raw) {
  const errs = [];
  if (!raw || typeof raw !== "object") fail("userOp JSON must be an object");
  if (!isAddress(raw.sender)) errs.push("sender is not a valid address");
  if (raw.nonce === undefined) errs.push("missing nonce");
  for (const f of ["initCode", "callData", "paymasterAndData", "signature", "factory", "factoryData", "paymaster", "paymasterData"]) {
    if (raw[f] !== undefined && !isHex(raw[f])) errs.push(`${f} is not valid hex`);
  }
  if (!raw.callData) errs.push("missing callData");
  if (!raw.signature || raw.signature === "0x") errs.push("missing signature — the UserOp must be signed by the account owner");

  // --- v0.8 decomposed -> v0.7 packed (permissionless 0.5.x wire format) ---
  let initCode = raw.initCode;
  if (initCode === undefined && raw.factory !== undefined) {
    if (raw.factory.toLowerCase() === ZERO_ADDRESS) initCode = "0x";
    else initCode = raw.factory + (raw.factoryData || "0x").slice(2);
  }
  let paymasterAndData = raw.paymasterAndData;
  if (paymasterAndData === undefined && raw.paymaster !== undefined) {
    if (raw.paymaster.toLowerCase() === ZERO_ADDRESS) paymasterAndData = "0x";
    else {
      const ver = raw.paymasterVerificationGasLimit !== undefined ? toBig(raw.paymasterVerificationGasLimit) : 0n;
      const post = raw.paymasterPostOpGasLimit !== undefined ? toBig(raw.paymasterPostOpGasLimit) : 0n;
      paymasterAndData =
        raw.paymaster +
        toHex(ver, { size: 16 }).slice(2) +
        toHex(post, { size: 16 }).slice(2) +
        (raw.paymasterData || "0x").slice(2);
    }
  }

  let accountGasLimits, gasFees;
  if (raw.accountGasLimits && raw.gasFees) {
    if (!isHex(raw.accountGasLimits) || raw.accountGasLimits.length !== 66) errs.push("accountGasLimits must be 32-byte hex");
    if (!isHex(raw.gasFees) || raw.gasFees.length !== 66) errs.push("gasFees must be 32-byte hex");
    accountGasLimits = raw.accountGasLimits;
    gasFees = raw.gasFees;
  } else {
    // unpacked -> packed: accountGasLimits = verificationGasLimit (u128) ++ callGasLimit (u128)
    //                    gasFees         = maxPriorityFeePerGas (u128) ++ maxFeePerGas (u128)
    for (const f of ["verificationGasLimit", "callGasLimit", "maxFeePerGas", "maxPriorityFeePerGas"]) {
      if (raw[f] === undefined) errs.push(`missing ${f} (or provide packed accountGasLimits/gasFees)`);
    }
    if (errs.length === 0) {
      const pack128 = (a, b) => toHex((toBig(a) << 128n) | toBig(b), { size: 32 });
      accountGasLimits = pack128(raw.verificationGasLimit, raw.callGasLimit);
      gasFees = pack128(raw.maxPriorityFeePerGas, raw.maxFeePerGas);
    }
  }
  if (raw.preVerificationGas === undefined) errs.push("missing preVerificationGas");
  if (errs.length) fail(`invalid UserOp: ${errs.join("; ")}`);

  const op = {
    sender: raw.sender,
    nonce: toBig(raw.nonce),
    initCode: initCode || "0x",
    callData: raw.callData,
    accountGasLimits,
    preVerificationGas: toBig(raw.preVerificationGas),
    gasFees,
    paymasterAndData: paymasterAndData || "0x",
    signature: raw.signature,
  };
  // Sanity: gas limits must be non-zero so the op can execute.
  const verGas = BigInt(op.accountGasLimits) >> 128n;
  const callGas = BigInt(op.accountGasLimits) & ((1n << 128n) - 1n);
  if (verGas === 0n || callGas === 0n) fail("verificationGasLimit / callGasLimit must be > 0");
  if (op.preVerificationGas === 0n) fail("preVerificationGas must be > 0");
  return op;
}

/** v0.7 userOpHash (EIP-4337): keccak256(abi.encode(packHash, entryPoint, chainId)).
 *  NOTE: the inner pack uses abi.encode (32-byte words, address left-padded),
 *  NOT encodePacked — the EntryPoint's getUserOpHash uses abi.encode, and
 *  encodePacked gives a different hash (found 2026-12-08: the shim reported
 *  wrong userOpHashes and receipt lookups never matched on-chain events). */
export function userOpHash(op) {
  const pack = keccak256(
    encodeAbiParameters(
      parseAbiParameters("address, uint256, bytes32, bytes32, bytes32, uint256, bytes32, bytes32"),
      [
        op.sender,
        op.nonce,
        keccak256(op.initCode),
        keccak256(op.callData),
        op.accountGasLimits,
        op.preVerificationGas,
        op.gasFees,
        keccak256(op.paymasterAndData),
      ]
    )
  );
  return keccak256(encodeAbiParameters(parseAbiParameters("bytes32, address, uint256"), [pack, ENTRYPOINT, BigInt(CHAIN_ID)]));
}

function buildCalldata(op, beneficiary) {
  return encodeFunctionData({
    abi: ENTRYPOINT_ABI,
    functionName: "handleOps",
    args: [[op], beneficiary],
  });
}

function loadRelayerAccount() {
  if (!existsSync(KEY_FILE)) fail(`relayer key file not found: ${KEY_FILE}`);
  const raw = JSON.parse(readFileSync(KEY_FILE, "utf8"));
  const key = raw?.data?.[0]?.private_key || raw?.private_key || raw?.privateKey;
  if (!key) fail("could not read private key from key file");
  return privateKeyToAccount(key);
}

function parseArgs(argv) {
  const out = { mode: "dry-run", port: 3001 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--userop") out.useropFile = argv[++i];
    else if (a === "--userop-json") out.useropJson = argv[++i];
    else if (a === "--rpc") out.rpc = argv[++i];
    else if (a === "--beneficiary") out.beneficiary = argv[++i];
    else if (a === "--key-file") out.keyFile = argv[++i];
    else if (a === "--port") out.port = Number(argv[++i]);
    else if (a === "--dry-run") out.mode = "dry-run";
    else if (a === "--simulate") out.mode = "simulate";
    else if (a === "--send") out.mode = "send";
    else if (a === "--serve") out.mode = "serve";
    else if (a === "--help" || a === "-h") { console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0].replace(/^\/\*\*\n?/, "")); process.exit(0); }
    else fail(`unknown argument: ${a}`);
  }
  return out;
}

function readUserOp(opts) {
  let raw;
  if (opts.useropFile) raw = JSON.parse(readFileSync(opts.useropFile, "utf8"));
  else if (opts.useropJson) raw = JSON.parse(opts.useropJson);
  else fail("provide --userop <file.json> or --userop-json '{...}'");
  return normalizeUserOp(raw.userOp || raw);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rpc = opts.rpc || RPC_URL;

  if (opts.mode === "serve") {
    const account = loadRelayerAccount();
    const publicClient = createPublicClient({ transport: http(rpc) });
    const walletClient = createWalletClient({ account, transport: http(rpc) });
    const server = createServer(async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      try {
        if (req.method === "GET" && req.url === "/health") {
          const balance = await publicClient.getBalance({ address: account.address });
          res.end(JSON.stringify({ ok: true, chainId: CHAIN_ID, entryPoint: ENTRYPOINT, relayer: account.address, balancePhRS: (Number(balance) / 1e18).toString() }));
          return;
        }
        if (req.method === "POST" && req.url === "/relay") {
          const body = await new Promise((resolve, reject) => {
            let d = ""; req.on("data", (c) => (d += c)); req.on("end", () => resolve(d)); req.on("error", reject);
          });
          const op = normalizeUserOp(JSON.parse(body).userOp || JSON.parse(body));
          const hash = await walletClient.writeContract({
            address: ENTRYPOINT, abi: ENTRYPOINT_ABI, functionName: "handleOps",
            args: [[op], account.address], chain: { id: CHAIN_ID, name: "Pharos Atlantic", nativeCurrency: { name: "PHRS", symbol: "PHRS", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } },
          });
          const receipt = await publicClient.waitForTransactionReceipt({ hash });
          res.end(JSON.stringify({ userOpHash: userOpHash(op), txHash: hash, status: receipt.status, explorerUrl: `${EXPLORER}/tx/${hash}` }));
          return;
        }
        res.statusCode = 404; res.end(JSON.stringify({ error: "use GET /health or POST /relay" }));
      } catch (e) {
        res.statusCode = 400; res.end(JSON.stringify({ error: String(e?.shortMessage || e?.message || e) }));
      }
    });
    server.listen(opts.port, () => console.log(`relayer listening on http://127.0.0.1:${opts.port} (POST /relay, GET /health)`));
    return;
  }

  const op = readUserOp(opts);
  const hash = userOpHash(op);
  const account = loadRelayerAccount();
  const beneficiary = opts.beneficiary || account.address;
  const calldata = buildCalldata(op, beneficiary);

  console.log(`userOpHash:   ${hash}`);
  console.log(`sender:       ${op.sender}`);
  console.log(`nonce:        ${op.nonce}`);
  console.log(`paymaster:    ${op.paymasterAndData === "0x" ? "(none — sender pays)" : op.paymasterAndData.slice(0, 42)}`);
  console.log(`beneficiary:  ${beneficiary}`);
  console.log(`calldata (${(calldata.length - 2) / 2} bytes): ${calldata.slice(0, 66)}...`);

  if (opts.mode === "dry-run") {
    console.log("dry-run OK — calldata built, nothing sent. Use --simulate to eth_call it, --send to submit.");
    return;
  }

  const publicClient = createPublicClient({ transport: http(rpc) });
  const chainId = await publicClient.getChainId();
  if (chainId !== CHAIN_ID) fail(`RPC chainId ${chainId} != Pharos Atlantic ${CHAIN_ID}`);

  if (opts.mode === "simulate") {
    try {
      await publicClient.call({ account: account.address, to: ENTRYPOINT, data: calldata });
      console.log("simulate OK — eth_call succeeded (op would execute).");
    } catch (e) {
      console.log(`simulate REVERTED: ${e?.shortMessage || e?.message || e}`);
      console.log("(A revert here is expected until the paymaster is deployed + funded and the account exists.)");
    }
    return;
  }

  // --send
  const balance = await publicClient.getBalance({ address: account.address });
  console.log(`relayer balance: ${balance} wei`);
  if (balance === 0n) fail("relayer has 0 PHRS — fund it from the faucet first, then re-run --send");
  const walletClient = createWalletClient({ account, transport: http(rpc) });
  const txHash = await walletClient.writeContract({
    address: ENTRYPOINT, abi: ENTRYPOINT_ABI, functionName: "handleOps",
    args: [[op], beneficiary],
    chain: { id: CHAIN_ID, name: "Pharos Atlantic", nativeCurrency: { name: "PHRS", symbol: "PHRS", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } },
  });
  console.log(`submitted: ${txHash}`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  console.log(`status: ${receipt.status}  block: ${receipt.blockNumber}`);
  console.log(`explorer: ${EXPLORER}/tx/${txHash}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { if (process.env.DEBUG) console.error(e); fail(e?.shortMessage || e?.message || String(e)); });
}
