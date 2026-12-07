// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SimpleAccount} from "./SimpleAccount.sol";

/// @title SimpleAccountFactory — deterministic CREATE2 factory for SimpleAccount.
/// @notice Deploys EIP-1167 minimal-proxy clones of a single SimpleAccount
///         implementation. Same external interface as eth-infinitism
///         SimpleAccountFactory v0.7: createAccount(owner, salt) /
///         getAddress(owner, salt).
/// @dev Deviation from upstream (deliberate, safer): the CREATE2 salt is
///      keccak256(owner, salt), so getAddress(owner, salt) is actually
///      owner-dependent — two owners can never collide on the same salt.
contract SimpleAccountFactory {
    SimpleAccount public immutable accountImplementation;

    event AccountCreated(address indexed account, address indexed owner, uint256 salt);

    error AddressMismatch();

    constructor(address _entryPoint) {
        accountImplementation = new SimpleAccount(_entryPoint);
    }

    /// @notice Deploy (or return, if already deployed) the counterfactual
    ///         account for `owner` + `salt`. CREATE2 address is deterministic.
    /// @param owner EOA that owns the new smart account.
    /// @param salt Caller-chosen salt; combined with owner for the CREATE2 salt.
    /// @return The account (newly deployed clone, or the existing one).
    function createAccount(address owner, uint256 salt) external returns (SimpleAccount) {
        address addr = getAddress(owner, salt);
        if (addr.code.length > 0) {
            return SimpleAccount(payable(addr));
        }
        bytes memory code = _cloneCode();
        address clone;
        bytes32 create2Salt = _create2Salt(owner, salt);
        assembly {
            clone := create2(0, add(code, 0x20), mload(code), create2Salt)
        }
        if (clone != addr) revert AddressMismatch();
        emit AccountCreated(clone, owner, salt);
        SimpleAccount(payable(clone)).initialize(owner);
        return SimpleAccount(payable(clone));
    }

    /// @notice Counterfactual address of the account for `owner` + `salt`
    ///         (no code deployed yet). Use it as the UserOp sender before creation.
    function getAddress(address owner, uint256 salt) public view returns (address) {
        bytes32 initCodeHash = keccak256(_cloneCode());
        return address(
            uint160(
                uint256(
                    keccak256(
                        abi.encodePacked(bytes1(0xff), address(this), _create2Salt(owner, salt), initCodeHash)
                    )
                )
            )
        );
    }

    function _create2Salt(address owner, uint256 salt) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(owner, salt));
    }

    /// @notice EIP-1167 minimal proxy init code pointing at the implementation.
    function _cloneCode() internal view returns (bytes memory) {
        return abi.encodePacked(
            hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", address(accountImplementation), hex"5af43d82803e903d91602b57fd5bf3"
        );
    }
}
