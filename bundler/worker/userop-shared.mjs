/**
 * Shared ERC-4337 v0.7 UserOp helpers — Worker-safe port of the same logic in
 * `../relayer/relay.mjs` (normalizeUserOp + userOpHash). Throws Errors instead
 * of calling process.exit, so it works in both Node and Cloudflare Workers.
 * No secrets here.
 */
import { keccak256, encodeAbiParameters, parseAbiParameters, isAddress, toHex } from "viem";

const ENTRYPOINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const CHAIN_ID = 688689;

function toBig(v, name) {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(v);
  if (typeof v === "string") return v.startsWith("0x") ? BigInt(v) : BigInt(v);
  throw new Error(`field ${name} has unsupported type ${typeof v}`);
}

function isHex(s) {
  return typeof s === "string" && /^0x[0-9a-fA-F]*$/.test(s) && s.length % 2 === 0;
}

/** Normalize packed or unpacked v0.7 UserOp JSON into the packed struct. */
export function normalizeUserOp(raw) {
  const errs = [];
  if (!raw || typeof raw !== "object") throw new Error("userOp JSON must be an object");
  if (!isAddress(raw.sender)) errs.push("sender is not a valid address");
  if (raw.nonce === undefined) errs.push("missing nonce");
  for (const f of ["initCode", "callData", "paymasterAndData", "signature"]) {
    if (raw[f] !== undefined && !isHex(raw[f])) errs.push(`${f} is not valid hex`);
  }
  if (!raw.callData) errs.push("missing callData");
  if (!raw.signature || raw.signature === "0x")
    errs.push("missing signature — the UserOp must be signed by the account owner");

  let accountGasLimits, gasFees;
  if (raw.accountGasLimits && raw.gasFees) {
    if (!isHex(raw.accountGasLimits) || raw.accountGasLimits.length !== 66)
      errs.push("accountGasLimits must be 32-byte hex");
    if (!isHex(raw.gasFees) || raw.gasFees.length !== 66)
      errs.push("gasFees must be 32-byte hex");
    accountGasLimits = raw.accountGasLimits;
    gasFees = raw.gasFees;
  } else {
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
  if (errs.length) throw new Error(`invalid UserOp: ${errs.join("; ")}`);

  const op = {
    sender: raw.sender,
    nonce: toBig(raw.nonce),
    initCode: raw.initCode || "0x",
    callData: raw.callData,
    accountGasLimits,
    preVerificationGas: toBig(raw.preVerificationGas),
    gasFees,
    paymasterAndData: raw.paymasterAndData || "0x",
    signature: raw.signature,
  };
  const verGas = BigInt(op.accountGasLimits) >> 128n;
  const callGas = BigInt(op.accountGasLimits) & ((1n << 128n) - 1n);
  if (verGas === 0n || callGas === 0n)
    throw new Error("verificationGasLimit / callGasLimit must be > 0");
  if (op.preVerificationGas === 0n) throw new Error("preVerificationGas must be > 0");
  return op;
}

/** v0.7 userOpHash (EIP-4337): keccak256(abi.encode(packHash, entryPoint, chainId)).
 *  The inner pack uses abi.encode (32-byte words), NOT encodePacked — the
 *  EntryPoint's getUserOpHash uses abi.encode. */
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
  return keccak256(
    encodeAbiParameters(parseAbiParameters("bytes32, address, uint256"), [pack, ENTRYPOINT, BigInt(CHAIN_ID)])
  );
}
