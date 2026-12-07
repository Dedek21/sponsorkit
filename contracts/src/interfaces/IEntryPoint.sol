// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal vendored ERC-4337 EntryPoint v0.7 interfaces for SponsorKit.
/// Sourced from the ERC-4337 v0.7 spec / eth-infinitism account-abstraction v0.7
/// (no upstream dependency installed; these are the only EntryPoint-facing
/// types SponsorKit needs). Do NOT edit the packing: validationData layout is
/// aggregator (low 160 bits) | validAfter (48 bits @160) | validUntil (48 bits @208).

struct PackedUserOperation {
    address sender;
    uint256 nonce;
    bytes initCode;
    bytes callData;
    bytes32 accountGasLimits;
    uint256 preVerificationGas;
    bytes32 gasFees;
    bytes paymasterAndData;
    bytes signature;
}

interface IEntryPoint {
    function depositTo(address account) external payable;
    function balanceOf(address account) external view returns (uint256);
    function withdrawTo(address payable withdrawAddress, uint256 amount) external;
    function addStake(uint32 unstakeDelaySec) external payable;
    function unlockStake() external;
    function withdrawStake(address payable withdrawAddress) external;
    function getNonce(address sender, uint192 key) external view returns (uint256);
    function getUserOpHash(PackedUserOperation calldata userOp) external view returns (bytes32);
    function handleOps(PackedUserOperation[] calldata ops, address payable beneficiary) external;
}

interface IPaymaster {
    enum PostOpMode {
        opSucceeded,
        opReverted,
        postOpReverted
    }

    function validatePaymasterUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash, uint256 maxCost)
        external
        returns (bytes memory context, uint256 validationData);

    function postOp(PostOpMode mode, bytes calldata context, uint256 actualGasCost, uint256 actualUserOpFeePerGas)
        external;
}

/// @notice EntryPoint v0.7 validationData packing (see Helpers._packValidationData).
///         CANONICAL layout: aggregator in bits [0:160], validUntil in [160:208],
///         validAfter in [208:256]. An earlier version of this library had
///         validAfter/validUntil SWAPPED (internally consistent, so forge tests
///         passed) — but the real EntryPoint reads the canonical layout, so the
///         paymaster's window came out as validAfter=now+600 / validUntil=now
///         and every sponsored UserOp reverted AA32 "paymaster expired or not
///         due" on Atlantic (2026-12-08). Fixed to the canonical layout.
library ValidationDataLib {
    function pack(uint48 validAfter, uint48 validUntil) internal pure returns (uint256) {
        // aggregator = address(0) (low 160 bits) => no signature aggregation.
        return (uint256(validUntil) << 160) | (uint256(validAfter) << 208);
    }

    function unpack(uint256 validationData)
        internal
        pure
        returns (address aggregator, uint48 validAfter, uint48 validUntil)
    {
        aggregator = address(uint160(validationData));
        validUntil = uint48(validationData >> 160);
        validAfter = uint48(validationData >> 208);
    }
}
