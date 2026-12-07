// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm} from "../test/Vm.sol";
import {QuotaPaymaster} from "../src/QuotaPaymaster.sol";
import {DemoTarget} from "../src/DemoTarget.sol";
import {SimpleAccountFactory} from "../src/SimpleAccountFactory.sol";

/// @title Deploy SponsorKit to Pharos Atlantic Testnet.
/// @notice Reads the deployer key from ../wallets/deployer.json (mode 600).
///         NEVER prints or logs the key. Deploys factory + paymaster + demo
///         target, allowlists the demo target + official testnet USDC, and
///         funds the paymaster EntryPoint deposit.
///         Usage (real):  forge script script/Deploy.s.sol --rpc-url atlantic --broadcast
///         Simulate:      forge script script/Deploy.s.sol --rpc-url atlantic --simulate
///         Deposit size:  SPONSOR_DEPOSIT_WEI env var, default 0.02 ether
///         (faucet max is 0.05 PHRS per 12h — keep it modest).
///         Writes deployments-atlantic.json in the project root.
contract DeploySponsorKit {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address internal constant ENTRY_POINT = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;
    address internal constant USDC = 0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B;
    address internal constant EXPECTED_DEPLOYER = 0xB9BA1dc469024003c41518C3FcF8401dc3cDF499;
    uint256 internal constant CHAIN_ID = 688689;

    // Demo policy (Track 1 headline boundaries): 3 sponsored tx per user
    // per 24h, 0.005 PHRS gas/user/day, 0.02 PHRS/day global sponsor budget.
    // Faucet gives max 0.05 PHRS per 12h, so the deposit stays modest.
    uint256 internal constant DAILY_GAS_CAP = 0.005 ether;
    uint256 internal constant DAILY_TX_CAP = 3;
    uint256 internal constant GLOBAL_DAILY_BUDGET = 0.02 ether;
    uint256 internal constant DEFAULT_DEPOSIT = 0.02 ether;

    function run() external {
        uint256 pk = _readDeployerKey();
        address deployer = vm.addr(pk);
        require(deployer == EXPECTED_DEPLOYER, "Deploy: unexpected deployer address");
        uint256 depositWei = vm.envOr("SPONSOR_DEPOSIT_WEI", DEFAULT_DEPOSIT);

        vm.startBroadcast(pk);
        SimpleAccountFactory factory = new SimpleAccountFactory(ENTRY_POINT);
        QuotaPaymaster.Policy memory pol = QuotaPaymaster.Policy({
            dailyGasCap: DAILY_GAS_CAP,
            dailyTxCap: DAILY_TX_CAP,
            globalDailyBudget: GLOBAL_DAILY_BUDGET
        });
        QuotaPaymaster paymaster = new QuotaPaymaster(ENTRY_POINT, deployer, pol);
        DemoTarget demo = new DemoTarget();
        address[] memory targets = new address[](2);
        targets[0] = address(demo);
        targets[1] = USDC;
        paymaster.setTargetsAllowed(targets, true);
        paymaster.deposit{value: depositWei}();
        // Activation demo: the sponsor (Account A = deployer) activates itself
        // so sponsored ops can be tested immediately; Account B activations
        // happen later, one paid activate() tx per user.
        paymaster.activate(deployer);
        vm.stopBroadcast();

        require(paymaster.sponsorDeposit() >= depositWei, "Deploy: deposit not funded");

        string memory json = "{\n";
        json = string.concat(json, '  "status": "deployed",\n');
        json = string.concat(json, '  "chainId": ', vm.toString(CHAIN_ID), ",\n");
        json = string.concat(json, '  "chain": "Pharos Atlantic Testnet",\n');
        json = string.concat(json, '  "entryPoint": "', vm.toString(ENTRY_POINT), '",\n');
        json = string.concat(json, '  "usdc": "', vm.toString(USDC), '",\n');
        json = string.concat(json, '  "deployer": "', vm.toString(deployer), '",\n');
        json = string.concat(json, '  "factory": "', vm.toString(address(factory)), '",\n');
        json = string.concat(json, '  "paymaster": "', vm.toString(address(paymaster)), '",\n');
        json = string.concat(json, '  "demoTarget": "', vm.toString(address(demo)), '",\n');
        json = string.concat(json, '  "sponsorDepositWei": "', vm.toString(depositWei), '",\n');
        json = string.concat(json, '  "policy": {"dailyGasCapWei": "', vm.toString(DAILY_GAS_CAP), '", ');
        json = string.concat(json, '"dailyTxCap": ', vm.toString(DAILY_TX_CAP), ', ');
        json = string.concat(json, '"globalDailyBudgetWei": "', vm.toString(GLOBAL_DAILY_BUDGET), '"},\n');
        json = string.concat(json, '  "allowlist": ["', vm.toString(address(demo)), '", "');
        json = string.concat(json, vm.toString(USDC), '"],\n');
        json = string.concat(json, '  "explorer": "https://atlantic.pharosscan.xyz",\n');
        json = string.concat(json, '  "note": "tx hashes filled from broadcast/ artifacts after a real run"\n');
        json = string.concat(json, "}\n");
        vm.writeJson(json, "deployments-atlantic.json");
    }

    /// @dev Reads ../wallets/deployer.json and returns .data[0].private_key
    ///      as a uint256. The key value is never logged or returned on-chain.
    function _readDeployerKey() internal returns (uint256) {
        string memory file = vm.readFile("../wallets/deployer.json");
        string memory keyHex = vm.parseJsonString(file, ".data[0].private_key");
        return _hexToUint(keyHex);
    }

    function _hexToUint(string memory s) internal pure returns (uint256 result) {
        bytes memory b = bytes(s);
        uint256 start = 0;
        if (b.length >= 2 && b[0] == "0" && (b[1] == "x" || b[1] == "X")) {
            start = 2;
        }
        for (uint256 i = start; i < b.length; i++) {
            uint8 c = uint8(b[i]);
            uint256 nibble;
            if (c >= 48 && c <= 57) nibble = c - 48;
            else if (c >= 97 && c <= 102) nibble = c - 87;
            else if (c >= 65 && c <= 70) nibble = c - 55;
            else revert("Deploy: bad hex in key file");
            result = (result << 4) | nibble;
        }
    }
}
