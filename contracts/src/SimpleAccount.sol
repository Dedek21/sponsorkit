// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IEntryPoint, PackedUserOperation} from "./interfaces/IEntryPoint.sol";
import {ECDSA} from "./libs/ECDSA.sol";

/// @title SimpleAccount — minimal ERC-4337 v0.7 smart account.
/// @notice Vendored minimal account (same external interface as eth-infinitism
///         SimpleAccount v0.7): owner-signature validation over the
///         eth-signed userOpHash, execute/executeBatch via EntryPoint or owner.
///         Deployed behind EIP-1167 clones by SimpleAccountFactory.
contract SimpleAccount {
    address public immutable entryPoint;
    address public owner;

    bool private _initialized;

    event SimpleAccountInitialized(address indexed entryPoint, address indexed owner);

    error NotEntryPoint();
    error NotEntryPointOrOwner();
    error AlreadyInitialized();
    error CallFailed();

    constructor(address _entryPoint) {
        entryPoint = _entryPoint;
    }

    /// @notice One-time init for a clone: sets the account owner. Called by
    ///         the factory right after deployment; reverts if already initialized.
    function initialize(address _owner) external {
        if (_initialized) revert AlreadyInitialized();
        _initialized = true;
        owner = _owner;
        emit SimpleAccountInitialized(entryPoint, _owner);
    }

    receive() external payable {}

    /// @notice EntryPoint v0.7 account validation. Returns 0 on a good owner
    ///         signature, 1 (SIG_VALIDATION_FAILED) otherwise. Pays the
    ///         EntryPoint prefund if the account is underfunded.
    function validateUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash, uint256 missingAccountFunds)
        external
        returns (uint256 validationData)
    {
        if (msg.sender != entryPoint) revert NotEntryPoint();
        validationData = _validateSignature(userOp, userOpHash);
        _payPrefund(missingAccountFunds);
    }

    /// @notice Execute one call from this account. EntryPoint (during a
    ///         UserOp) or the owner may call it. Revert data propagates.
    function execute(address dest, uint256 value, bytes calldata func) external {
        _requireFromEntryPointOrOwner();
        (bool ok, bytes memory ret) = dest.call{value: value}(func);
        if (!ok) _revertWith(ret);
    }

    /// @notice Execute a batch of calls atomically. EntryPoint or owner only.
    function executeBatch(address[] calldata dest, uint256[] calldata values, bytes[] calldata func) external {
        _requireFromEntryPointOrOwner();
        require(dest.length == values.length && dest.length == func.length, "length mismatch");
        for (uint256 i = 0; i < dest.length; i++) {
            (bool ok, bytes memory ret) = dest[i].call{value: values[i]}(func[i]);
            if (!ok) _revertWith(ret);
        }
    }

    /// @notice Fund this account's EntryPoint deposit (pays gas when no paymaster).
    /// @dev Forwards msg.value into EntryPoint depositTo for this account.
    function addDeposit() external payable {
        IEntryPoint(entryPoint).depositTo{value: msg.value}(address(this));
    }

    /// @notice This account's EntryPoint deposit balance.
    function getDeposit() external view returns (uint256) {
        return IEntryPoint(entryPoint).balanceOf(address(this));
    }

    function _validateSignature(PackedUserOperation calldata userOp, bytes32 userOpHash)
        internal
        view
        returns (uint256 validationData)
    {
        bytes32 hash = ECDSA.toEthSignedMessageHash(userOpHash);
        address signer = ECDSA.recover(hash, userOp.signature);
        if (signer != owner) return 1; // SIG_VALIDATION_FAILED
        return 0; // SIG_VALIDATION_SUCCESS
    }

    function _payPrefund(uint256 missingAccountFunds) internal {
        if (missingAccountFunds != 0) {
            (bool success,) = payable(msg.sender).call{value: missingAccountFunds}("");
            require(success, "prefund failed");
        }
    }

    function _requireFromEntryPointOrOwner() internal view {
        if (msg.sender != entryPoint && msg.sender != owner) revert NotEntryPointOrOwner();
    }

    function _revertWith(bytes memory ret) internal pure {
        assembly {
            revert(add(ret, 32), mload(ret))
        }
    }
}
