#!/usr/bin/env node
/**
 * SponsorKit — on-chain proof orchestrator (Pharos Atlantic Testnet).
 *
 * Runs the full submission proof flow and records every hash in
 * proof/proof-hashes.json:
 *
 *   0. Snapshot Account B balances BEFORE (EOA + smart account, PHRS + USDC).
 *   1. Account A activation: fund paymaster deposit if low + set the demo
 *      policy (3 sponsored tx / user / 24h) if needed + activate(Account B).
 *   2. CONTROL (a): plain EOA tx from Account B (0 PHRS) — must fail.
 *      CONTROL (b): sponsored UserOp BEFORE activation — bundler/paymaster
 *      must reject it (NotActivated).
 *   3. Three sponsored UserOperations from Account B's smart account
 *      (1 USDC transfer each if Account A can fund B with testnet USDC,
 *      otherwise DemoTarget.increment() calls). All must succeed.
 *   4. Fourth sponsored attempt in the same 24h window — must be REJECTED
 *      (paymaster QuotaExceeded).
 *   5. Global sponsor cap: spentGlobalToday() + budget read before/after.
 *   6. Snapshot Account B balances AFTER (PHRS must still be 0).
 *
 * Usage:
 *   node run-proof.mjs [--dry-run] [--bundler <url>]
 *
 *   --dry-run   Print every planned step + read-only state. Sends NOTHING.
 *   (default)   Execute the live proof against Atlantic.
 *
 * Env overrides:
 *   DEPLOYMENTS_PATH  default ../contracts/deployments-atlantic.json
 *   BUNDLER_URL       default http://localhost:3000 (self-hosted Alto)
 *   RPC_URL           default https://atlantic.dplabs-internal.com
 *
 * Keys (never printed, never written to the output JSON):
 *   Account A (deployer/sponsor): ../wallets/deployer.json  (cast format)
 *   Account B (sponsored user):   ./account-b-key.json       (mode 600)
 *
 * SAFETY: refuses to run (even --dry-run) if the deployments file is
 * missing. It NEVER invents addresses or hashes — every hash in the
 * output file comes from a real RPC/bundler response.
 *
 * Free testnet only. No mainnet. No user wallets.
 */
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  encodeFunctionData,
  concat,
  toHex,
  formatEther,
  formatUnits,
  isAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const DIR = dirname(fileURLToPath(import.meta.url));
const RPC_URL = process.env.RPC_URL || "https://atlantic.dplabs-internal.com";
const EXPLORER = "https://atlantic.pharosscan.xyz";
const CHAIN_ID = 688689;
const ENTRYPOINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const USDC_DECIMALS = 6;
const SALT = 0n;
const DEMO_TX_CAP = 3n; // headline proof policy: 3 sponsored tx / user / 24h
const USDC_PER_TX = 1_000_000n; // 1 USDC (6 decimals)
const USDC_FUND_AMOUNT = 3_000_000n; // 3 USDC to B's smart account

const DEPLOYMENTS_PATH =
  process.env.DEPLOYMENTS_PATH ||
  join(DIR, "..", "contracts", "deployments-atlantic.json");
const OUT_PATH = join(DIR, "proof-hashes.json");

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const bundlerFlag = args.indexOf("--bundler");
const BUNDLER_URL =
  process.env.BUNDLER_URL ||
  (bundlerFlag >= 0 ? args[bundlerFlag + 1] : "http://localhost:3000");

// A dry-run must NEVER overwrite the live proof file: it writes its plan
// artifact to proof-hashes.dry-run.json instead. (Before this fix a dry-run
// clobbered proof-hashes.json with dryRun:true, and verify-proof.mjs then
// refused to verify it — the README's step 7 broke its own step 8.
// Fixed 2026-12-08 during the 5-minute reproduction run 1.)
const SAVE_PATH = DRY_RUN
  ? join(DIR, "proof-hashes.dry-run.json")
  : OUT_PATH;

const pharosAtlantic = {
  id: CHAIN_ID,
  name: "Pharos Atlantic Testnet",
  nativeCurrency: { name: "PHRS", symbol: "PHRS", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "PharosScan", url: EXPLORER } },
};

const PAYMASTER_ABI = parseAbi([
  "function activate(address user)",
  "function activated(address user) view returns (bool)",
  "function deposit() payable",
  "function setPolicy(uint256 dailyGasCap, uint256 dailyTxCap, uint256 globalDailyBudget)",
  "function policy() view returns (uint256 dailyGasCap, uint256 dailyTxCap, uint256 globalDailyBudget)",
  "function quotaOf(address user) view returns (uint256 gasCap, uint256 txCap, uint256 spent, uint256 txCount, uint256 remainingGas, uint256 remainingTx)",
  "function spentToday(address user) view returns (uint256)",
  "function txCountToday(address user) view returns (uint256)",
  "function spentGlobalToday() view returns (uint256)",
  "function remainingToday(address user) view returns (uint256)",
  "function sponsorDeposit() view returns (uint256)",
  "function allowedTargets(address target) view returns (bool)",
]);
const FACTORY_ABI = parseAbi([
  "function getAddress(address owner, uint256 salt) view returns (address)",
  "function createAccount(address owner, uint256 salt) returns (address)",
]);
const ACCOUNT_ABI = parseAbi([
  "function execute(address dest, uint256 value, bytes func)",
]);
const DEMO_ABI = parseAbi(["function increment() returns (uint256)"]);
const ERC20_ABI = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
]);
const ENTRYPOINT_ABI = parseAbi([
  "function getNonce(address sender, uint192 key) view returns (uint256)",
  "function getUserOpHash((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) op) view returns (bytes32)",
  "function balanceOf(address account) view returns (uint256)",
]);

const txUrl = (h) => `${EXPLORER}/tx/${h}`;
const fail = (msg) => {
  console.error(`\nERROR: ${msg}`);
  process.exit(1);
};
const step = (n, title) => console.log(`\n=== Step ${n}: ${title} ===`);
const note = (m) => console.log(`  ${m}`);
const dry = (m) => console.log(`  [dry-run] ${m}`);

// ---------------------------------------------------------------------------
// Load inputs (refuse if deployments file is missing — never invent addresses)
// ---------------------------------------------------------------------------
if (!existsSync(DEPLOYMENTS_PATH)) {
  fail(
    `deployments file not found: ${DEPLOYMENTS_PATH}\n` +
      `  The contracts subagent has not deployed yet. Run this script again once\n` +
      `  ~/workspace/pharos-challenge/contracts/deployments-atlantic.json exists.\n` +
      `  (Override with DEPLOYMENTS_PATH=<path> for testing.)`
  );
}
const deployments = JSON.parse(readFileSync(DEPLOYMENTS_PATH, "utf8"));
for (const k of ["factory", "paymaster", "demoTarget", "usdc", "deployer"]) {
  if (!deployments[k] || !isAddress(deployments[k]))
    fail(`deployments file is missing/invalid field "${k}" — refusing to guess it.`);
}
if (deployments.chainId !== CHAIN_ID)
  fail(`deployments chainId ${deployments.chainId} != ${CHAIN_ID} — wrong network file.`);

const loadKey = (path, desc) => {
  if (!existsSync(path)) fail(`${desc} key file not found: ${path}`);
  const j = JSON.parse(readFileSync(path, "utf8"));
  const pk = j.privateKey || j.private_key || j.data?.[0]?.privateKey || j.data?.[0]?.private_key;
  const addr = j.address || j.data?.[0]?.address;
  if (!pk || !addr) fail(`${desc} key file has no privateKey/address.`);
  return { pk, addr };
};
const accountB = JSON.parse(readFileSync(join(DIR, "account-b.json"), "utf8"));

// Keys are only needed for the LIVE run (signing + sending). A dry-run is
// read-only — plan + live state — so it must work from a fresh clone with
// no key files present. (A fresh clone has neither wallets/deployer.json
// nor proof/account-b-key.json; both are gitignored by design. Before this
// change the script refused to run even --dry-run without both keys, which
// broke the README's 5-minute reproduction path — fixed 2026-12-08.)
let accountA = null;
let accountBSigner = null;
let walletA = null;
if (!DRY_RUN) {
  const accountAKey = loadKey(
    join(DIR, "..", "wallets", "deployer.json"),
    "Account A (deployer)"
  );
  const accountBKey = loadKey(join(DIR, "account-b-key.json"), "Account B");
  if (accountB.address.toLowerCase() !== accountBKey.addr.toLowerCase())
    fail("account-b.json address does not match account-b-key.json — fix before running.");
  accountA = privateKeyToAccount(accountAKey.pk);
  accountBSigner = privateKeyToAccount(accountBKey.pk);
  walletA = createWalletClient({
    chain: pharosAtlantic,
    transport: http(RPC_URL),
    account: accountA,
  });
  if (accountA.address.toLowerCase() !== deployments.deployer.toLowerCase()) {
    console.warn(
      `WARNING: deployer key address ${accountA.address} != deployments.deployer ${deployments.deployer}. ` +
        `Activation txs are owner-only; they will revert unless this key owns the paymaster.`
    );
  }
}
// Display address for Account A: the key's address on a live run, the
// deployments record's address in dry-run (no key loaded).
const accountAAddress = DRY_RUN ? deployments.deployer : accountA.address;

const publicClient = createPublicClient({ chain: pharosAtlantic, transport: http(RPC_URL) });

const PAYMASTER = deployments.paymaster;
const FACTORY = deployments.factory;
const DEMO = deployments.demoTarget;
const USDC = deployments.usdc;

// Bundler JSON-RPC helper (raw, so the script does not depend on a 4337 SDK).
async function bundlerRpc(method, params) {
  const res = await fetch(BUNDLER_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) {
    const e = new Error(j.error.message || JSON.stringify(j.error));
    e.code = j.error.code;
    e.data = j.error.data;
    throw e;
  }
  return j.result;
}

const record = {
  generatedAt: new Date().toISOString(),
  dryRun: DRY_RUN,
  chain: "Pharos Atlantic Testnet",
  chainId: CHAIN_ID,
  rpc: RPC_URL,
  bundler: BUNDLER_URL,
  explorer: EXPLORER,
  entryPoint: ENTRYPOINT,
  accountA: accountAAddress,
  accountB: accountB.address,
  deployments: {
    factory: FACTORY,
    paymaster: PAYMASTER,
    demoTarget: DEMO,
    usdc: USDC,
  },
  steps: {},
};
const save = () => writeFileSync(SAVE_PATH, JSON.stringify(record, null, 2) + "\n");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function balances(label) {
  const smart = await publicClient.readContract({
    address: FACTORY,
    abi: FACTORY_ABI,
    functionName: "getAddress",
    args: [accountB.address, SALT],
  });
  const [eoaPh, smartPh, eoaUsdc, smartUsdc, block] = await Promise.all([
    publicClient.getBalance({ address: accountB.address }),
    publicClient.getBalance({ address: smart }),
    publicClient.readContract({ address: USDC, abi: ERC20_ABI, functionName: "balanceOf", args: [accountB.address] }),
    publicClient.readContract({ address: USDC, abi: ERC20_ABI, functionName: "balanceOf", args: [smart] }),
    publicClient.getBlockNumber(),
  ]);
  const out = {
    blockNumber: block.toString(),
    accountB_EOA_PHRS: formatEther(eoaPh),
    accountB_smartAccount: smart,
    accountB_smartAccount_PHRS: formatEther(smartPh),
    accountB_EOA_USDC: formatUnits(eoaUsdc, USDC_DECIMALS),
    accountB_smartAccount_USDC: formatUnits(smartUsdc, USDC_DECIMALS),
  };
  console.log(`  [${label}] block ${block} — B EOA: ${out.accountB_EOA_PHRS} PHRS / ${out.accountB_EOA_USDC} USDC; B smart account ${smart}: ${out.accountB_smartAccount_PHRS} PHRS / ${out.accountB_smartAccount_USDC} USDC`);
  return { ...out, smartAccount: smart };
}

async function paymasterState(label) {
  const [pol, spentGlobal, deposit] = await Promise.all([
    publicClient.readContract({ address: PAYMASTER, abi: PAYMASTER_ABI, functionName: "policy" }),
    publicClient.readContract({ address: PAYMASTER, abi: PAYMASTER_ABI, functionName: "spentGlobalToday" }),
    publicClient.readContract({ address: PAYMASTER, abi: PAYMASTER_ABI, functionName: "sponsorDeposit" }),
  ]);
  const [gasCap, txCap, globalBudget] = pol;
  const out = {
    dailyGasCapWei: gasCap.toString(),
    dailyTxCap: txCap.toString(),
    globalDailyBudgetWei: globalBudget.toString(),
    spentGlobalTodayWei: spentGlobal.toString(),
    remainingGlobalTodayWei: (globalBudget > spentGlobal ? globalBudget - spentGlobal : 0n).toString(),
    sponsorDepositWei: deposit.toString(),
    sponsorDepositPHRS: formatEther(deposit),
  };
  console.log(`  [${label}] policy gasCap=${formatEther(gasCap)} PHRS txCap=${txCap} globalBudget=${formatEther(globalBudget)} PHRS | spentGlobalToday=${formatEther(spentGlobal)} PHRS remainingGlobal=${formatEther(BigInt(out.remainingGlobalTodayWei))} PHRS | deposit=${formatEther(deposit)} PHRS`);
  return out;
}

async function quotaOf(user) {
  const q = await publicClient.readContract({
    address: PAYMASTER, abi: PAYMASTER_ABI, functionName: "quotaOf", args: [user],
  });
  return { gasCap: q[0], txCap: q[1], spent: q[2], txCount: q[3], remainingGas: q[4], remainingTx: q[5] };
}

async function sendAsA({ address, abi, functionName, args, value = 0n, label }) {
  if (DRY_RUN) {
    dry(`would send from Account A: ${functionName}(${args.map(String).join(", ")}) value=${formatEther(value)} PHRS`);
    return { hash: null, note: "dry-run: not sent" };
  }
  const hash = await walletA.writeContract({ address, abi, functionName, args, value });
  note(`${label}: ${hash}  ${txUrl(hash)}`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  note(`  mined in block ${receipt.blockNumber} status=${receipt.status}`);
  if (receipt.status !== "success") fail(`${label} tx reverted: ${hash}`);
  return { hash, blockNumber: receipt.blockNumber.toString(), explorerUrl: txUrl(hash) };
}

// Build + (optionally) submit one sponsored UserOp from B's smart account.
// call: { dest, value, func } executed via SimpleAccount.execute.
async function sponsoredUserOp({ smart, call, label }) {
  if (DRY_RUN) {
    dry(`${label}: would build + submit UserOp (sender ${smart}) via bundler ${BUNDLER_URL} — not submitted`);
    return { userOpHash: null, submitted: false, note: "dry-run: planned only" };
  }
  const isDeployed = (await publicClient.getBytecode({ address: smart })) !== undefined;
  const initCode = isDeployed
    ? "0x"
    : concat([FACTORY, encodeFunctionData({ abi: FACTORY_ABI, functionName: "createAccount", args: [accountB.address, SALT] })]);
  const callData = encodeFunctionData({
    abi: ACCOUNT_ABI, functionName: "execute", args: [call.dest, call.value, call.func],
  });
  const nonce = await publicClient.readContract({
    address: ENTRYPOINT, abi: ENTRYPOINT_ABI, functionName: "getNonce", args: [smart, 0],
  });
  const paymasterAndData = concat([
    PAYMASTER,
    toHex(100000n, { size: 16 }), // validationGasLimit
    // postOpGasLimit: 250,000. The paymaster's postOp costs 198,038 gas on
    // first use (cold SSTOREs for the user + global daily buckets, measured
    // live 2026-12-08). 100,000 made postOp run OOG -> PostOpReverted with
    // empty reason, which rolled back the whole execution (success=false,
    // counter never moved, quota never accrued) on every run-5 op.
    toHex(250000n, { size: 16 }), // postOpGasLimit
  ]);
  const fees = await publicClient.estimateFeesPerGas();
  const maxFeePerGas = fees.maxFeePerGas ?? (await publicClient.getGasPrice());
  const maxPriorityFeePerGas = fees.maxPriorityFeePerGas ?? 0n;
  // EIP-4337 v0.7 packed layout: gasFees = maxPriorityFeePerGas (high 128 bits)
  // ++ maxFeePerGas (low 128 bits). (Was concat([maxFee, maxPriority]) — swapped:
  // that made EntryPoint read maxFeePerGas=0, so the sponsor would be charged 0
  // and the executor never refunded. Fixed 2026-12-08 during e2e proof run;
  // matches sdk/src/userop.ts packUserOp and bundler/relayer/relay.mjs.)
  const gasFees = concat([toHex(maxPriorityFeePerGas, { size: 16 }), toHex(maxFeePerGas, { size: 16 })]);

  const draft = {
    sender: smart,
    nonce: toHex(nonce),
    initCode,
    callData,
    accountGasLimits: concat([toHex(500000n, { size: 16 }), toHex(500000n, { size: 16 })]),
    preVerificationGas: toHex(100000n),
    gasFees,
    paymasterAndData,
    signature: "0x",
  };
  // Ask the bundler for real gas limits (also surfaces a paymaster revert early).
  let est;
  try {
    est = await bundlerRpc("eth_estimateUserOperationGas", [draft, ENTRYPOINT]);
  } catch (e) {
    if (DRY_RUN) {
      dry(`${label}: bundler unreachable (${String(e.message || e).slice(0, 120)}) — UserOp built, not submitted`);
      return { userOpHash: null, submitted: false, note: "dry-run: bundler unreachable, UserOp built only" };
    }
    throw e;
  }
  const userOp = {
    ...draft,
    accountGasLimits: concat([
      toHex(BigInt(est.verificationGasLimit), { size: 16 }),
      toHex(BigInt(est.callGasLimit), { size: 16 }),
    ]),
    preVerificationGas: toHex(BigInt(est.preVerificationGas)),
  };
  const userOpHash = await publicClient.readContract({
    address: ENTRYPOINT, abi: ENTRYPOINT_ABI, functionName: "getUserOpHash", args: [userOp],
  });
  // NOTE: viem signMessage({ message: { raw: userOpHash } }) already applies
  // the EIP-191 prefix ONCE (hashMessage({raw}) == toEthSignedMessageHash),
  // which is exactly what SimpleAccount._validateSignature expects. Do NOT
  // wrap userOpHash in hashMessage() first — that double-prefixes and the
  // signature fails with AA24 (proven by recovery test 2026-12-08).
  const signature = await accountBSigner.signMessage({ message: { raw: userOpHash } });
  const signed = { ...userOp, signature };
  if (DRY_RUN) {
    dry(`${label}: built UserOp (sender ${smart}, nonce ${nonce}, hash ${userOpHash}) — not submitted`);
    return { userOpHash, submitted: false };
  }
  const sentHash = await bundlerRpc("eth_sendUserOperation", [signed, ENTRYPOINT]);
  note(`${label}: UserOp hash ${sentHash}`);
  const receipt = await waitForUserOpReceipt(sentHash);
  note(`  bundled in tx ${receipt.receipt.transactionHash} block ${receipt.receipt.blockNumber} — success=${receipt.success}  ${txUrl(receipt.receipt.transactionHash)}`);
  if (!receipt.success) fail(`${label}: UserOp receipt reports failure.`);
  return {
    userOpHash: sentHash,
    txHash: receipt.receipt.transactionHash,
    blockNumber: receipt.receipt.blockNumber.toString(),
    explorerUrl: txUrl(receipt.receipt.transactionHash),
    success: receipt.success,
  };
}

async function waitForUserOpReceipt(userOpHash, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await bundlerRpc("eth_getUserOperationReceipt", [userOpHash]);
      if (r) return r;
    } catch { /* bundler may 404 until indexed — retry */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  fail(`timed out waiting for UserOp receipt ${userOpHash}`);
}

// ---------------------------------------------------------------------------
// MAIN
// ---------------------------------------------------------------------------
async function main() {
  console.log(`SponsorKit proof run — ${DRY_RUN ? "DRY RUN (nothing sent)" : "LIVE"}`);
  console.log(`  Account A (sponsor/deployer): ${accountAAddress}`);
  console.log(`  Account B (sponsored user):   ${accountB.address}`);
  console.log(`  Paymaster: ${PAYMASTER}  Factory: ${FACTORY}  DemoTarget: ${DEMO}`);
  console.log(`  Bundler: ${BUNDLER_URL}  RPC: ${RPC_URL}`);

  // --- Step 0: balances BEFORE -------------------------------------------
  step(0, "Balances BEFORE (Account B must be 0 PHRS)");
  let before, globalBefore, quotaBefore;
  try {
    before = await balances("BEFORE");
    globalBefore = await paymasterState("BEFORE");
    quotaBefore = await quotaOf(before.smartAccount); // paymaster keys usage by userOp.sender = the SMART account, not the EOA
  } catch (e) {
    if (!DRY_RUN) throw e;
    // Dry-run against placeholder deployments: the contracts are not on-chain
    // yet, so read-only calls fail. Print the plan instead of dying.
    console.log(`  [dry-run] on-chain reads failed (${String(e.message || e).slice(0, 200)}) — contracts not deployed yet; continuing with the step plan only.`);
    before = { blockNumber: "n/a", accountB_EOA_PHRS: "unknown (not deployed)", accountB_smartAccount: "unknown (not deployed)", accountB_smartAccount_PHRS: "unknown (not deployed)", accountB_EOA_USDC: "unknown", accountB_smartAccount_USDC: "unknown", smartAccount: "unknown (not deployed)" };
    globalBefore = { dailyGasCapWei: "unknown", dailyTxCap: "unknown", globalDailyBudgetWei: "unknown", spentGlobalTodayWei: "unknown", remainingGlobalTodayWei: "unknown", sponsorDepositWei: "unknown", sponsorDepositPHRS: "unknown" };
    quotaBefore = { txCount: "unknown", txCap: "unknown", remainingTx: "unknown" };
  }
  note(`  B quota before: txCount=${quotaBefore.txCount}/${quotaBefore.txCap} remainingTx=${quotaBefore.remainingTx}`);
  record.steps.before = { balances: before, paymaster: globalBefore, quota: { txCount: quotaBefore.txCount.toString(), txCap: quotaBefore.txCap.toString(), remainingTx: quotaBefore.remainingTx.toString() } };

  const smart = before.smartAccount;

  // --- Step 0b: pre-activation control (must run BEFORE activation) --------
  step("0b", "CONTROL (b): sponsored UserOp BEFORE activation — must be REJECTED");
  // willPay activation keys on the USEROP SENDER = the smart account, NOT the
  // owner EOA. (First live runs activated the EOA and every sponsored op
  // reverted NotActivated(smartAccount) — decoded from the raw RPC revert
  // data 2026-12-08. The paymaster checks activated[userOp.sender].)
  let wasActivatedBeforeRun = false;
  try {
    wasActivatedBeforeRun = await publicClient.readContract({
      address: PAYMASTER, abi: PAYMASTER_ABI, functionName: "activated", args: [smart],
    });
  } catch (e) {
    if (!DRY_RUN) throw e;
    console.log(`  [dry-run] activated() read failed (contracts not deployed yet) — assuming not activated for the plan.`);
    wasActivatedBeforeRun = false;
  }
  let controlB;
  if (wasActivatedBeforeRun) {
    controlB = {
      expected: "rejection (NotActivated)",
      result: "NOT RE-RUNNABLE: Account B was already activated before this run, so a pre-activation UserOp cannot be demonstrated for B again. The pre-activation rejection must be captured on the FIRST proof run (fresh B), or with a fresh throwaway user.",
      note: "Do not fabricate this hash. Re-run the full proof with a fresh Account B to capture it.",
    };
    note(`  ${controlB.result}`);
  } else if (DRY_RUN) {
    dry("would submit a DemoTarget.increment() UserOp for B before activate() — expected bundler rejection (NotActivated)");
    controlB = { expected: "rejection (NotActivated)", result: "dry-run: not attempted" };
  } else {
    try {
      await sponsoredUserOp({
        smart,
        call: { dest: DEMO, value: 0n, func: encodeFunctionData({ abi: DEMO_ABI, functionName: "increment" }) },
        label: "pre-activation UserOp (expected rejection)",
      });
      controlB = { expected: "rejection (NotActivated)", result: "UNEXPECTED SUCCESS — UserOp accepted before activation (activation gate NOT enforced; proof invalid)" };
      console.warn("  WARNING: pre-activation UserOp unexpectedly succeeded.");
    } catch (e) {
      controlB = { expected: "rejection (NotActivated)", result: "REJECTED as expected", error: String(e.message || e).slice(0, 800) };
      note(`  Rejected as expected: ${controlB.error}`);
    }
  }
  record.steps.controlPreActivation = controlB;

  // --- Step 1: activation --------------------------------------------------
  step(1, "Account A activation (fund deposit + set 3-tx policy + activate B)");
  const alreadyActivated = wasActivatedBeforeRun;
  note(`  B already activated? ${alreadyActivated}`);
  const activation = {};
  if (DRY_RUN) {
    dry("would check deposit; top up to 0.05 PHRS if low");
    dry("would call setPolicy(gasCap, 3, globalBudget) if dailyTxCap != 3");
    dry("would call activate(Account B smart account) if not already activated");
    activation.deposit = { hash: null, note: "dry-run: not sent" };
    activation.setPolicy = { hash: null, note: "dry-run: not sent" };
    activation.activate = { hash: null, note: "dry-run: not sent" };
  } else if (BigInt(globalBefore.sponsorDepositWei) < 50_000_000_000_000_000n) {
    // Top the EntryPoint deposit up to 0.05 PHRS so sponsorship is funded.
    const topUp = 50_000_000_000_000_000n - BigInt(globalBefore.sponsorDepositWei);
    note(`  Deposit low (${formatEther(BigInt(globalBefore.sponsorDepositWei))} PHRS) — topping up ${formatEther(topUp)} PHRS`);
    activation.deposit = await sendAsA({ address: PAYMASTER, abi: PAYMASTER_ABI, functionName: "deposit", args: [], value: topUp, label: "deposit()" });
  } else {
    note(`  Deposit sufficient (${globalBefore.sponsorDepositPHRS} PHRS) — no top-up needed`);
    activation.deposit = { hash: null, note: "deposit already funded" };
  }
  if (!DRY_RUN && BigInt(globalBefore.dailyTxCap) !== DEMO_TX_CAP) {
    note(`  Deployed dailyTxCap=${globalBefore.dailyTxCap} — setting demo policy txCap=${DEMO_TX_CAP} (gas cap + global budget unchanged)`);
    activation.setPolicy = await sendAsA({
      address: PAYMASTER, abi: PAYMASTER_ABI, functionName: "setPolicy",
      args: [BigInt(globalBefore.dailyGasCapWei), DEMO_TX_CAP, BigInt(globalBefore.globalDailyBudgetWei)],
      label: "setPolicy(3 tx/user/day)",
    });
  } else if (!DRY_RUN) {
    note(`  Policy already dailyTxCap=3 — no setPolicy needed`);
    activation.setPolicy = { hash: null, note: "policy already 3 tx/user/day" };
  }
  if (!alreadyActivated) {
    activation.activate = await sendAsA({
      address: PAYMASTER, abi: PAYMASTER_ABI, functionName: "activate",
      args: [smart], label: "activate(Account B smart account)",
    });
  } else {
    note("  B smart account already activated — no activate() tx needed (activation was recorded in an earlier run)");
    activation.activate = { hash: null, note: "already activated in an earlier run" };
  }
  record.steps.activation = activation;

  // --- Step 2: controls ----------------------------------------------------
  step(2, "CONTROL (a): plain EOA tx from Account B (0 PHRS) — must FAIL");
  let controlA;
  if (DRY_RUN) {
    dry("would attempt a 0.0001 PHRS EOA transfer from B — expected to fail (insufficient funds)");
    controlA = { expected: "failure (insufficient funds)", result: "dry-run: not attempted" };
  } else {
    try {
      const walletB = createWalletClient({ chain: pharosAtlantic, transport: http(RPC_URL), account: accountBSigner });
      const hash = await walletB.sendTransaction({ to: accountA.address, value: 100_000_000_000_000n });
      controlA = { expected: "failure", result: `UNEXPECTED SUCCESS — tx ${hash} (Account B paid its own gas; proof invalid)`, txHash: hash, explorerUrl: txUrl(hash) };
      console.warn("  WARNING: control tx unexpectedly succeeded — Account B must hold PHRS. Investigate before submitting.");
    } catch (e) {
      controlA = { expected: "failure (insufficient funds)", result: "FAILED as expected", error: String(e.message || e).slice(0, 500) };
      note(`  Failed as expected: ${controlA.error}`);
    }
  }
  record.steps.controlPlainTx = controlA;

  // --- Step 3: fund B with USDC (if possible) + 3 sponsored txs -----------
  step(3, "Three sponsored UserOperations from Account B");
  let aUsdc = 0n;
  if (DRY_RUN) {
    dry("would check Account A USDC balance; if >= 3 USDC, fund B's smart account and send 1 USDC x3, else DemoTarget.increment() x3");
  } else {
    aUsdc = await publicClient.readContract({ address: USDC, abi: ERC20_ABI, functionName: "balanceOf", args: [accountA.address] });
  }
  const useUsdc = aUsdc >= USDC_FUND_AMOUNT;
  let fundTx = null;
  if (useUsdc) {
    note(`  Account A holds ${formatUnits(aUsdc, USDC_DECIMALS)} USDC — funding B's smart account with 3 USDC`);
    fundTx = await sendAsA({
      address: USDC, abi: ERC20_ABI, functionName: "transfer",
      args: [smart, USDC_FUND_AMOUNT], label: "USDC transfer A -> B smart account (3 USDC)",
    });
  } else if (DRY_RUN) {
    dry("USDC funding decision deferred to live run (Account A USDC balance read live)");
  } else {
    note(`  Account A holds only ${formatUnits(aUsdc, USDC_DECIMALS)} USDC (< 3) — USDC variant blocked; using DemoTarget.increment() calls instead (no USDC needed). BLOCKER: fund Account A with Atlantic testnet USDC to demo the USDC transfer variant.`);
  }
  record.steps.usdcFunding = fundTx || { note: `Account A USDC ${formatUnits(aUsdc, USDC_DECIMALS)} < 3 — used DemoTarget variant`, hash: null };

  const sponsored = [];
  for (let i = 1; i <= 3; i++) {
    const call = useUsdc
      ? { dest: USDC, value: 0n, func: encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [accountA.address, USDC_PER_TX] }) }
      : { dest: DEMO, value: 0n, func: encodeFunctionData({ abi: DEMO_ABI, functionName: "increment" }) };
    let r;
    try {
      r = await sponsoredUserOp({ smart, call, label: `sponsored tx ${i}/3 (${useUsdc ? "1 USDC transfer" : "DemoTarget.increment()"})` });
    } catch (e) {
      r = { error: String(e.message || e).slice(0, 800) };
      note(`  sponsored tx ${i}/3 FAILED: ${r.error}`);
      if (!DRY_RUN) fail(`sponsored tx ${i}/3 failed — proof cannot complete. Error: ${r.error}`);
    }
    sponsored.push(r);
    if (!DRY_RUN) {
      const q = await quotaOf(smart); // smart account, not the EOA — the paymaster keys usage by userOp.sender
      note(`  quota after tx ${i}: txCount=${q.txCount}/${q.txCap} remainingTx=${q.remainingTx}`);
    }
  }
  record.steps.sponsored = sponsored;

  // --- Step 4: 4th attempt — must be rejected ------------------------------
  step(4, "Fourth sponsored attempt (same 24h window) — must be REJECTED (QuotaExceeded)");
  let fourth;
  if (DRY_RUN) {
    dry("would submit a 4th sponsored UserOp — expected bundler/paymaster rejection (QuotaExceeded, 3/3 used)");
    fourth = { expected: "rejection (QuotaExceeded)", result: "dry-run: not attempted" };
  } else {
    const call = useUsdc
      ? { dest: USDC, value: 0n, func: encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [accountA.address, USDC_PER_TX] }) }
      : { dest: DEMO, value: 0n, func: encodeFunctionData({ abi: DEMO_ABI, functionName: "increment" }) };
    try {
      const r = await sponsoredUserOp({ smart, call, label: "sponsored tx 4/3 (expected rejection)" });
      fourth = { expected: "rejection (QuotaExceeded)", result: `UNEXPECTED SUCCESS — UserOp accepted: ${JSON.stringify(r)} (quota NOT enforced; proof invalid)`, ...r };
      console.warn("  WARNING: 4th UserOp unexpectedly succeeded — quota enforcement failed. Do not submit this proof.");
    } catch (e) {
      fourth = { expected: "rejection (QuotaExceeded)", result: "REJECTED as expected", error: String(e.message || e).slice(0, 800) };
      note(`  Rejected as expected: ${fourth.error}`);
    }
  }
  record.steps.fourthAttempt = fourth;

  // --- Step 5: global cap + balances AFTER ---------------------------------
  step(5, "Global sponsor cap + balances AFTER");
  let after, globalAfter, quotaAfter;
  try {
    after = await balances("AFTER");
    globalAfter = await paymasterState("AFTER");
    quotaAfter = await quotaOf(smart); // smart account, not the EOA — the paymaster keys usage by userOp.sender
  } catch (e) {
    if (!DRY_RUN) throw e;
    console.log(`  [dry-run] after-state reads failed (contracts not deployed yet) — plan only.`);
    after = { ...before };
    globalAfter = { ...globalBefore };
    quotaAfter = { txCount: "unknown", txCap: "unknown", remainingTx: "unknown" };
  }
  note(`  B quota after: txCount=${quotaAfter.txCount}/${quotaAfter.txCap} remainingTx=${quotaAfter.remainingTx}`);
  record.steps.after = { balances: after, paymaster: globalAfter, quota: { txCount: quotaAfter.txCount.toString(), txCap: quotaAfter.txCap.toString(), remainingTx: quotaAfter.remainingTx.toString() } };

  const phrsStillZero = DRY_RUN
    ? null // not verifiable until a live run
    : after.accountB_EOA_PHRS === "0" && after.accountB_smartAccount_PHRS === "0";
  record.verdict = {
    accountB_PHRS_still_zero: phrsStillZero,
    sponsoredSucceeded: DRY_RUN ? null : sponsored.filter((s) => s.txHash).length,
    fourthRejected: DRY_RUN ? null : fourth?.result?.startsWith("REJECTED"),
    controlPlainTxFailed: DRY_RUN ? null : controlA?.result?.startsWith("FAILED"),
  };
  console.log(`\n=== VERDICT ===`);
  if (DRY_RUN) {
    console.log(`  (dry-run: verdict fields are null — nothing executed; re-run live for real values)`);
  }
  console.log(`  Account B PHRS still 0 (EOA + smart account): ${phrsStillZero}`);
  console.log(`  Sponsored txs succeeded: ${record.verdict.sponsoredSucceeded === null ? "n/a (dry-run)" : record.verdict.sponsoredSucceeded + "/3"}`);
  console.log(`  4th attempt rejected: ${record.verdict.fourthRejected}`);
  console.log(`  Control plain tx failed: ${record.verdict.controlPlainTxFailed}`);
  if (!phrsStillZero && !DRY_RUN) console.warn("  WARNING: Account B PHRS is not 0 — gasless proof is INVALID.");

  save();
  console.log(`\nWrote ${SAVE_PATH}`);
  if (DRY_RUN) console.log("Dry run complete — nothing was sent on-chain.");
}

main().catch((e) => {
  console.error("\nFATAL:", e);
  try { save(); } catch {}
  process.exit(1);
});
