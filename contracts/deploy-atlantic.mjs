// Deploy SponsorKit to Pharos Atlantic Testnet via viem.
// forge script cannot run against the Atlantic RPC (PARAM_VERIFY_ERROR on
// fork init), so this script sends the same 6-tx sequence directly.
// Key is read from ../wallets/deployer.json (mode 600) and NEVER printed.
// Usage: node deploy-atlantic.mjs   (run from contracts/ with viem resolvable)
import { readFileSync, writeFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, http, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const RPC = 'https://atlantic.dplabs-internal.com';
const ENTRY_POINT = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
const USDC = '0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B';
const EXPLORER = 'https://atlantic.pharosscan.xyz';
const EXPECTED_DEPLOYER = '0xB9BA1dc469024003c41518C3FcF8401dc3cDF499';
const DEPOSIT = parseEther('0.02');
const POLICY = { dailyGasCap: 5000000000000000n, dailyTxCap: 3n, globalDailyBudget: 20000000000000000n };
// Base fee on Atlantic is 1 gwei (verified live); 2 gwei max fee leaves headroom.
const FEES = { maxFeePerGas: 2000000000n, maxPriorityFeePerGas: 1000000000n };

const chain = {
  id: 688689,
  name: 'Pharos Atlantic Testnet',
  nativeCurrency: { name: 'PHRS', symbol: 'PHRS', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
};

const keyFile = JSON.parse(readFileSync('../wallets/deployer.json', 'utf8'));
const account = privateKeyToAccount(keyFile.data[0].private_key);
if (account.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
  throw new Error(`unexpected deployer address: ${account.address}`);
}

const publicClient = createPublicClient({ chain, transport: http(RPC) });
const walletClient = createWalletClient({ account, chain, transport: http(RPC) });

function loadArtifact(name) {
  const j = JSON.parse(readFileSync(`./out/${name}.sol/${name}.json`, 'utf8'));
  return { abi: j.abi, bytecode: j.bytecode.object };
}

const txHashes = {};
async function deploy(name, args) {
  const { abi, bytecode } = loadArtifact(name);
  const hash = await walletClient.deployContract({ abi, bytecode, args, ...FEES });
  console.log(`deploy ${name}: tx ${hash}`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${name} deploy failed, tx ${hash}`);
  console.log(`  -> ${receipt.contractAddress} (gas ${receipt.gasUsed})`);
  return { address: receipt.contractAddress, hash, abi };
}

async function call(name, abi, address, functionName, args = [], opts = {}) {
  const hash = await walletClient.writeContract({ abi, address, functionName, args, ...FEES, ...opts });
  console.log(`${name}: tx ${hash}`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${name} failed, tx ${hash}`);
  console.log(`  ok (gas ${receipt.gasUsed})`);
  return hash;
}

const bal0 = await publicClient.getBalance({ address: account.address });
console.log(`deployer ${account.address} balance: ${bal0} wei (${Number(bal0) / 1e18} PHRS)`);

const factory = await deploy('SimpleAccountFactory', [ENTRY_POINT]);
txHashes.factory = factory.hash;
const paymaster = await deploy('QuotaPaymaster', [ENTRY_POINT, account.address, POLICY]);
txHashes.paymaster = paymaster.hash;
const demo = await deploy('DemoTarget', []);
txHashes.demoTarget = demo.hash;

txHashes.setTargetsAllowed = await call(
  'setTargetsAllowed(demo, USDC)', paymaster.abi, paymaster.address,
  'setTargetsAllowed', [[demo.address, USDC], true],
);
txHashes.deposit = await call(
  'deposit 0.02 PHRS', paymaster.abi, paymaster.address, 'deposit', [], { value: DEPOSIT },
);
txHashes.activate = await call(
  'activate(deployer)', paymaster.abi, paymaster.address, 'activate', [account.address],
);

// Verify on-chain state
const deposit = await publicClient.readContract({ abi: paymaster.abi, address: paymaster.address, functionName: 'sponsorDeposit' });
const policy = await publicClient.readContract({ abi: paymaster.abi, address: paymaster.address, functionName: 'policy' });
const activated = await publicClient.readContract({ abi: paymaster.abi, address: paymaster.address, functionName: 'activated', args: [account.address] });
console.log(`verify: sponsorDeposit=${deposit} policy=${policy} activated(deployer)=${activated}`);
if (deposit < DEPOSIT) throw new Error('deposit not funded');
if (!activated) throw new Error('deployer not activated');

const bal1 = await publicClient.getBalance({ address: account.address });
console.log(`deployer balance after: ${bal1} wei (${Number(bal1) / 1e18} PHRS)`);

const out = {
  status: 'deployed',
  chainId: 688689,
  chain: 'Pharos Atlantic Testnet',
  entryPoint: ENTRY_POINT,
  usdc: USDC,
  deployer: account.address,
  factory: factory.address,
  paymaster: paymaster.address,
  demoTarget: demo.address,
  sponsorDepositWei: DEPOSIT.toString(),
  policy: {
    dailyGasCapWei: POLICY.dailyGasCap.toString(),
    dailyTxCap: Number(POLICY.dailyTxCap),
    globalDailyBudgetWei: POLICY.globalDailyBudget.toString(),
  },
  allowlist: [demo.address, USDC],
  explorer: EXPLORER,
  txHashes,
  note: 'Deployed via contracts/deploy-atlantic.mjs (viem) — forge script cannot run against the Atlantic RPC (PARAM_VERIFY_ERROR on fork init).',
};
writeFileSync('./deployments-atlantic.json', JSON.stringify(out, null, 2) + '\n');
console.log('wrote deployments-atlantic.json');
console.log(JSON.stringify(out, null, 2));
