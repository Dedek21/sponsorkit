// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal vendored Foundry cheatcode interface (subset of Vm).
///         SponsorKit tests use only these cheatcodes so the suite does not
///         depend on forge-std.
interface Vm {
    function warp(uint256 newTimestamp) external;
    function roll(uint256 newHeight) external;
    function prank(address msgSender) external;
    function startPrank(address msgSender) external;
    function stopPrank() external;
    function deal(address account, uint256 newBalance) external;
    function addr(uint256 privateKey) external returns (address);
    function sign(uint256 privateKey, bytes32 digest) external returns (uint8 v, bytes32 r, bytes32 s);
    function expectRevert() external;
    function expectRevert(bytes calldata revertData) external;
    function expectRevert(bytes4 revertData) external;
    function expectEmit(bool checkTopic1, bool checkTopic2, bool checkTopic3, bool checkData) external;
    function expectEmit(bool checkTopic1, bool checkTopic2, bool checkTopic3, bool checkData, address emitter)
        external;
    function readFile(string calldata path) external returns (string memory data);
    function parseJsonString(string calldata json, string calldata key) external returns (string memory);
    function envOr(string calldata name, uint256 defaultValue) external returns (uint256 value);
    function toString(address value) external returns (string memory);
    function toString(uint256 value) external returns (string memory);
    function startBroadcast(uint256 privateKey) external;
    function stopBroadcast() external;
    function writeJson(string calldata json, string calldata path) external;
}
