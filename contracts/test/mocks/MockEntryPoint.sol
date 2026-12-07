// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IEntryPoint, IPaymaster, PackedUserOperation} from "../../src/interfaces/IEntryPoint.sol";
import {SimpleAccount} from "../../src/SimpleAccount.sol";

/// @title MockEntryPoint — test double for EntryPoint v0.7.
/// @notice Holds deposits, enforces the AA31 deposit check, and drives the
///         paymaster/account calls the real EntryPoint would make during
///         handleOps — simplified (no gas metering, no nonce checks).
contract MockEntryPoint {
    mapping(address => uint256) public deposits;
    uint256 public stake;

    function depositTo(address account) external payable {
        deposits[account] += msg.value;
    }

    function balanceOf(address account) external view returns (uint256) {
        return deposits[account];
    }

    function withdrawTo(address payable to, uint256 amount) external {
        deposits[msg.sender] -= amount;
        (bool ok,) = to.call{value: amount}("");
        require(ok, "withdraw failed");
    }

    function addStake(uint32 /*unstakeDelaySec*/) external payable {
        stake += msg.value;
    }

    function unlockStake() external {}

    function withdrawStake(address payable to) external {
        uint256 s = stake;
        stake = 0;
        (bool ok,) = to.call{value: s}("");
        require(ok, "stake withdraw failed");
    }

    function getNonce(address /*sender*/, uint192 /*key*/) external pure returns (uint256) {
        return 0;
    }

    /// @notice Mirrors EntryPoint v0.7 getUserOpHash: hashes only the
    ///         non-signature fields (signature is NOT part of the hash).
    function getUserOpHash(PackedUserOperation calldata userOp) external view returns (bytes32) {
        bytes32 preimage = keccak256(
            abi.encode(
                userOp.sender,
                userOp.nonce,
                keccak256(userOp.initCode),
                keccak256(userOp.callData),
                userOp.accountGasLimits,
                userOp.preVerificationGas,
                userOp.gasFees,
                keccak256(userOp.paymasterAndData)
            )
        );
        return keccak256(abi.encode(preimage, address(this), block.chainid));
    }

    receive() external payable {}

    /// @notice Validate-only path (no postOp): mirrors EntryPoint's paymaster
    ///         validation, including the deposit check.
    function runValidateOnly(IPaymaster pm, PackedUserOperation calldata op, uint256 maxCost)
        external
        returns (bytes memory context, uint256 validationData)
    {
        require(deposits[address(pm)] >= maxCost, "AA31 paymaster deposit too low");
        bytes32 hash = this.getUserOpHash(op);
        (context, validationData) = pm.validatePaymasterUserOp(op, hash, maxCost);
    }

    /// @notice Validate + postOp path: deducts the actual gas cost from the
    ///         paymaster deposit, like the real EntryPoint does.
    function runSponsoredOp(IPaymaster pm, PackedUserOperation calldata op, uint256 maxCost, uint256 actualGasCost)
        external
        returns (bytes memory context, uint256 validationData)
    {
        require(deposits[address(pm)] >= maxCost, "AA31 paymaster deposit too low");
        bytes32 hash = this.getUserOpHash(op);
        (context, validationData) = pm.validatePaymasterUserOp(op, hash, maxCost);
        deposits[address(pm)] -= actualGasCost;
        pm.postOp(IPaymaster.PostOpMode.opSucceeded, context, actualGasCost, 0);
    }

    /// @notice Full UserOp flow: account validation -> paymaster validation ->
    ///         account execution -> paymaster postOp.
    function runFullOp(
        SimpleAccount account,
        IPaymaster pm,
        PackedUserOperation calldata op,
        uint256 maxCost,
        uint256 actualGasCost
    ) external returns (uint256 accountValidationData, uint256 paymasterValidationData) {
        require(deposits[address(pm)] >= maxCost, "AA31 paymaster deposit too low");
        bytes32 hash = this.getUserOpHash(op);
        accountValidationData = account.validateUserOp(op, hash, 0);
        require(accountValidationData == 0, "account signature invalid");
        bytes memory context;
        (context, paymasterValidationData) = pm.validatePaymasterUserOp(op, hash, maxCost);
        // Execute the account's call as the EntryPoint would.
        (address dest, uint256 value, bytes memory func) = _decodeExecute(op.callData);
        account.execute(dest, value, func);
        deposits[address(pm)] -= actualGasCost;
        pm.postOp(IPaymaster.PostOpMode.opSucceeded, context, actualGasCost, 0);
    }

    /// @notice Call a paymaster's postOp directly as the EntryPoint
    ///         (e.g. to test opReverted / postOpReverted accounting).
    function callPostOp(IPaymaster pm, bytes calldata context, uint256 actualGasCost, IPaymaster.PostOpMode mode)
        external
    {
        deposits[address(pm)] -= actualGasCost;
        pm.postOp(mode, context, actualGasCost, 0);
    }

    /// @notice Call an account's validateUserOp as the EntryPoint.
    function callValidateUserOp(SimpleAccount account, PackedUserOperation calldata op, uint256 missingAccountFunds)
        external
        returns (uint256 validationData)
    {
        bytes32 hash = this.getUserOpHash(op);
        return account.validateUserOp(op, hash, missingAccountFunds);
    }

    /// @notice Decode an account execute(address,uint256,bytes) callData.
    function _decodeExecute(bytes calldata callData)
        internal
        pure
        returns (address dest, uint256 value, bytes memory func)
    {
        (dest, value, func) = abi.decode(callData[4:], (address, uint256, bytes));
    }
}
