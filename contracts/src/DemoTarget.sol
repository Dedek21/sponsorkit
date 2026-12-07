// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title DemoTarget — minimal demo app for sponsored calls.
/// @notice A counter plus a tip ledger. Used to show a sponsored
///         state-changing call through the QuotaPaymaster.
contract DemoTarget {
    uint256 public count;
    mapping(address => uint256) public tips;
    uint256 public totalTips;

    event Incremented(address indexed caller, uint256 newCount);
    event Tipped(address indexed from, address indexed to, uint256 amount);

    /// @notice Bump the counter by one. The sponsored demo call.
    function increment() external returns (uint256) {
        count += 1;
        emit Incremented(msg.sender, count);
        return count;
    }

    /// @notice Credit `amount` to `to`'s tip ledger (demo state change, no value moves).
    function tip(address to, uint256 amount) external {
        tips[to] += amount;
        totalTips += amount;
        emit Tipped(msg.sender, to, amount);
    }
}
