// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./TestBase.sol";
import {MockEntryPoint} from "./mocks/MockEntryPoint.sol";
import {QuotaPaymaster} from "../src/QuotaPaymaster.sol";
import {DemoTarget} from "../src/DemoTarget.sol";
import {SimpleAccount} from "../src/SimpleAccount.sol";
import {SimpleAccountFactory} from "../src/SimpleAccountFactory.sol";
import {IPaymaster, PackedUserOperation, ValidationDataLib} from "../src/interfaces/IEntryPoint.sol";

contract QuotaPaymasterTest is TestBase {
    MockEntryPoint internal entryPoint;
    QuotaPaymaster internal paymaster;
    DemoTarget internal demo;
    DemoTarget internal otherTarget;

    address internal userA = address(0xA11CE);
    address internal userB = address(0xB0B);
    address internal attacker = address(0xA77A);
    address internal stranger = address(0x9999);

    uint256 internal constant DAILY_GAS_CAP = 1 ether;
    uint256 internal constant DAILY_TX_CAP = 3;
    uint256 internal constant GLOBAL_BUDGET = 10 ether;

    function setUp() public {
        entryPoint = new MockEntryPoint();
        QuotaPaymaster.Policy memory pol =
            QuotaPaymaster.Policy({dailyGasCap: DAILY_GAS_CAP, dailyTxCap: DAILY_TX_CAP, globalDailyBudget: GLOBAL_BUDGET});
        paymaster = new QuotaPaymaster(address(entryPoint), address(this), pol);
        demo = new DemoTarget();
        otherTarget = new DemoTarget();
        paymaster.setTargetAllowed(address(demo), true);
        // Activation: sponsor (owner) activates the test users once.
        paymaster.activate(userA);
        paymaster.activate(userB);
        // Fund the paymaster deposit so the AA31 mock check passes.
        vm.deal(address(this), 100 ether);
        paymaster.deposit{value: 10 ether}();
    }

    // ------------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------------

    function _op(address sender, address target, bytes memory func) internal pure returns (PackedUserOperation memory) {
        bytes memory callData = abi.encodeWithSelector(SimpleAccount.execute.selector, target, uint256(0), func);
        return PackedUserOperation({
            sender: sender,
            nonce: 0,
            initCode: "",
            callData: callData,
            accountGasLimits: bytes32(0),
            preVerificationGas: 0,
            gasFees: bytes32(0),
            paymasterAndData: "",
            signature: ""
        });
    }

    function _opBatch(address sender, address[] memory targets) internal pure returns (PackedUserOperation memory) {
        uint256[] memory values = new uint256[](targets.length);
        bytes[] memory funcs = new bytes[](targets.length);
        for (uint256 i = 0; i < targets.length; i++) {
            funcs[i] = abi.encodeWithSelector(DemoTarget.increment.selector);
        }
        bytes memory callData =
            abi.encodeWithSelector(SimpleAccount.executeBatch.selector, targets, values, funcs);
        return PackedUserOperation({
            sender: sender,
            nonce: 0,
            initCode: "",
            callData: callData,
            accountGasLimits: bytes32(0),
            preVerificationGas: 0,
            gasFees: bytes32(0),
            paymasterAndData: "",
            signature: ""
        });
    }

    function _incrementCall() internal pure returns (bytes memory) {
        return abi.encodeWithSelector(DemoTarget.increment.selector);
    }

    // ------------------------------------------------------------------------
    // Activation
    // ------------------------------------------------------------------------

    function test_NotActivatedReverts() public {
        // `stranger` was never activated: willPay refuses before any quota check.
        PackedUserOperation memory op = _op(stranger, address(demo), _incrementCall());
        vm.expectRevert(abi.encodeWithSelector(QuotaPaymaster.NotActivated.selector, stranger));
        entryPoint.runValidateOnly(paymaster, op, 0.1 ether);
    }

    function test_OwnerOnlyActivate() public {
        vm.prank(attacker);
        vm.expectRevert(QuotaPaymaster.NotOwner.selector);
        paymaster.activate(stranger);

        assertFalse(paymaster.activated(stranger), "not activated yet");
        vm.expectEmit(true, false, false, false, address(paymaster));
        emit QuotaPaymaster.Activated(stranger);
        paymaster.activate(stranger);
        assertTrue(paymaster.activated(stranger), "activated by owner");
        // Now the previously refused user is sponsored.
        PackedUserOperation memory op = _op(stranger, address(demo), _incrementCall());
        entryPoint.runValidateOnly(paymaster, op, 0.1 ether);
    }

    // ------------------------------------------------------------------------
    // Allowlist
    // ------------------------------------------------------------------------

    function test_AllowlistRejectsNonAllowlistedTarget() public {
        PackedUserOperation memory op = _op(userA, address(otherTarget), _incrementCall());
        vm.expectRevert(
            abi.encodeWithSelector(QuotaPaymaster.TargetNotAllowed.selector, address(otherTarget))
        );
        entryPoint.runValidateOnly(paymaster, op, 0.1 ether);
    }

    function test_AllowlistRejectsUnknownSelector() public {
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        op.callData = abi.encodeWithSignature("doSomethingWeird()");
        bytes4 sel = bytes4(keccak256("doSomethingWeird()"));
        vm.expectRevert(abi.encodeWithSelector(QuotaPaymaster.UnknownCallSelector.selector, sel));
        entryPoint.runValidateOnly(paymaster, op, 0.1 ether);
    }

    function test_AllowlistRejectsEmptyCallData() public {
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        op.callData = "";
        vm.expectRevert(abi.encodeWithSelector(QuotaPaymaster.UnknownCallSelector.selector, bytes4(0)));
        entryPoint.runValidateOnly(paymaster, op, 0.1 ether);
    }

    function test_AllowlistRejectsBatchWithOneBadTarget() public {
        address[] memory targets = new address[](2);
        targets[0] = address(demo);
        targets[1] = address(otherTarget);
        PackedUserOperation memory op = _opBatch(userA, targets);
        vm.expectRevert(
            abi.encodeWithSelector(QuotaPaymaster.TargetNotAllowed.selector, address(otherTarget))
        );
        entryPoint.runValidateOnly(paymaster, op, 0.1 ether);
    }

    function test_AllowlistAcceptsBatchAllAllowed() public {
        paymaster.setTargetAllowed(address(otherTarget), true);
        address[] memory targets = new address[](2);
        targets[0] = address(demo);
        targets[1] = address(otherTarget);
        PackedUserOperation memory op = _opBatch(userA, targets);
        (bytes memory context, uint256 validationData) = entryPoint.runValidateOnly(paymaster, op, 0.1 ether);
        assertTrue(context.length > 0, "context expected");
        assertTrue(validationData != 0, "validationData expected");
    }

    function test_OnlyEntryPointCanCallValidateAndPostOp() public {
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        vm.expectRevert(QuotaPaymaster.NotEntryPoint.selector);
        paymaster.validatePaymasterUserOp(op, bytes32(0), 0.1 ether);
        vm.expectRevert(QuotaPaymaster.NotEntryPoint.selector);
        paymaster.postOp(IPaymaster.PostOpMode.opSucceeded, abi.encode(userA, address(demo)), 0.1 ether, 0);
    }

    // ------------------------------------------------------------------------
    // Per-user daily gas cap
    // ------------------------------------------------------------------------

    function test_PerUserDailyGasCap() public {
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        // Spend 0.4 ether of actual gas; maxCost 0.5 is within the 1 ether cap.
        entryPoint.runSponsoredOp(paymaster, op, 0.5 ether, 0.4 ether);
        assertEq(paymaster.spentToday(userA), 0.4 ether, "spent should be actual gas cost");
        // 0.4 spent + 0.7 maxCost = 1.1 > 1.0 cap -> refuse.
        vm.expectRevert(
            abi.encodeWithSelector(
                QuotaPaymaster.DailyGasCapExceeded.selector, userA, 0.4 ether, 0.7 ether, 1 ether
            )
        );
        entryPoint.runValidateOnly(paymaster, op, 0.7 ether);
        // 0.4 spent + 0.6 maxCost = 1.0 == cap -> allowed (boundary inclusive).
        entryPoint.runValidateOnly(paymaster, op, 0.6 ether);
    }

    // ------------------------------------------------------------------------
    // Per-user daily tx cap
    // ------------------------------------------------------------------------

    function test_PerUserDailyTxCap() public {
        // Headline boundary: 3 sponsored tx per user per 24h. 4th must revert.
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        entryPoint.runSponsoredOp(paymaster, op, 0.1 ether, 0.1 ether);
        entryPoint.runSponsoredOp(paymaster, op, 0.1 ether, 0.1 ether);
        entryPoint.runSponsoredOp(paymaster, op, 0.1 ether, 0.1 ether);
        assertEq(paymaster.txsUsedToday(userA), 3, "three txs used today");
        assertEq(paymaster.txCountToday(userA), 3, "three txs today");
        // Fourth tx exceeds DAILY_TX_CAP = 3.
        vm.expectRevert(
            abi.encodeWithSelector(QuotaPaymaster.QuotaExceeded.selector, userA, 3, 3)
        );
        entryPoint.runValidateOnly(paymaster, op, 0.1 ether);
        // Another activated user still has a full quota in the same window.
        entryPoint.runValidateOnly(paymaster, _op(userB, address(demo), _incrementCall()), 0.1 ether);
    }

    // ------------------------------------------------------------------------
    // Global daily budget
    // ------------------------------------------------------------------------

    function test_GlobalDailyCap() public {
        // Tighten the global budget to 1 ether for this test.
        paymaster.setPolicy(DAILY_GAS_CAP, DAILY_TX_CAP, 1 ether);
        PackedUserOperation memory opA = _op(userA, address(demo), _incrementCall());
        PackedUserOperation memory opB = _op(userB, address(demo), _incrementCall());
        entryPoint.runSponsoredOp(paymaster, opA, 0.6 ether, 0.6 ether);
        // User B is personally within cap, but global 0.6 + 0.6 = 1.2 > 1.0.
        vm.expectRevert(
            abi.encodeWithSelector(
                QuotaPaymaster.GlobalBudgetExceeded.selector, 0.6 ether, 0.6 ether, 1 ether
            )
        );
        entryPoint.runValidateOnly(paymaster, opB, 0.6 ether);
        // A smaller op still fits the global budget.
        entryPoint.runValidateOnly(paymaster, opB, 0.4 ether);
    }

    // ------------------------------------------------------------------------
    // Daily window reset
    // ------------------------------------------------------------------------

    function test_DailyWindowReset() public {
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        entryPoint.runSponsoredOp(paymaster, op, 0.9 ether, 0.9 ether);
        assertEq(paymaster.spentToday(userA), 0.9 ether);
        // Roll to the next day: quota is fresh.
        vm.warp(block.timestamp + 1 days + 1);
        assertEq(paymaster.spentToday(userA), 0, "spent resets next day");
        assertEq(paymaster.txCountToday(userA), 0, "tx count resets next day");
        assertEq(paymaster.remainingToday(userA), DAILY_GAS_CAP, "full quota next day");
        entryPoint.runValidateOnly(paymaster, op, 1 ether);
    }

    // ------------------------------------------------------------------------
    // postOp accounting + views + event
    // ------------------------------------------------------------------------

    function test_PostOpAccountingAndViews() public {
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        uint256 beforeDeposit = paymaster.sponsorDeposit();
        entryPoint.runSponsoredOp(paymaster, op, 0.5 ether, 0.123 ether);

        assertEq(paymaster.spentToday(userA), 0.123 ether, "spent = actualGasCost");
        assertEq(paymaster.remainingToday(userA), DAILY_GAS_CAP - 0.123 ether);
        assertEq(paymaster.spentGlobalToday(), 0.123 ether);
        assertEq(paymaster.remainingGlobalToday(), GLOBAL_BUDGET - 0.123 ether);
        assertEq(paymaster.txCountToday(userA), 1);
        assertEq(paymaster.txsUsedToday(userA), 1, "txsUsedToday counter");
        assertEq(paymaster.sponsorDeposit(), beforeDeposit - 0.123 ether, "deposit debited");

        (uint256 gasCap, uint256 txCap, uint256 spent, uint256 txCount, uint256 remainingGas, uint256 remainingTx) =
            paymaster.quotaOf(userA);
        assertEq(gasCap, DAILY_GAS_CAP);
        assertEq(txCap, DAILY_TX_CAP);
        assertEq(spent, 0.123 ether);
        assertEq(txCount, 1);
        assertEq(remainingGas, DAILY_GAS_CAP - 0.123 ether);
        assertEq(remainingTx, DAILY_TX_CAP - 1);
    }

    function test_SponsoredEventEmitted() public {
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        vm.expectEmit(true, true, false, true, address(paymaster));
        emit QuotaPaymaster.Sponsored(userA, address(demo), 0.2 ether, IPaymaster.PostOpMode.opSucceeded);
        entryPoint.runSponsoredOp(paymaster, op, 0.5 ether, 0.2 ether);
    }

    function test_ValidationDataWindow() public {
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        (, uint256 validationData) = entryPoint.runValidateOnly(paymaster, op, 0.1 ether);
        (address aggregator, uint48 validAfter, uint48 validUntil) =
            ValidationDataLib.unpack(validationData);
        assertEq(aggregator, address(0), "no aggregator");
        assertEq(uint256(validAfter), block.timestamp, "validAfter = now");
        assertEq(uint256(validUntil), block.timestamp + paymaster.VALIDITY_WINDOW(), "validUntil = now + window");
    }

    function test_EntryPointDepositTooLowRefuses() public {
        // Drain the paymaster deposit below maxCost.
        paymaster.withdrawTo(payable(address(this)), 10 ether);
        assertEq(paymaster.sponsorDeposit(), 0);
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        vm.expectRevert(bytes("AA31 paymaster deposit too low"));
        entryPoint.runValidateOnly(paymaster, op, 0.1 ether);
    }

    // ------------------------------------------------------------------------
    // Edge cases: boundaries, rollover, re-activation, zero addresses
    // ------------------------------------------------------------------------

    function test_GlobalBudgetExactlyReached() public {
        // Global budget 1 ether: spending exactly 1.0 is allowed; anything more reverts.
        paymaster.setPolicy(DAILY_GAS_CAP, DAILY_TX_CAP, 1 ether);
        PackedUserOperation memory opA = _op(userA, address(demo), _incrementCall());
        entryPoint.runSponsoredOp(paymaster, opA, 1 ether, 1 ether);
        assertEq(paymaster.spentGlobalToday(), 1 ether, "global fully spent");
        assertEq(paymaster.remainingGlobalToday(), 0, "nothing left globally");
        PackedUserOperation memory opB = _op(userB, address(demo), _incrementCall());
        vm.expectRevert(
            abi.encodeWithSelector(
                QuotaPaymaster.GlobalBudgetExceeded.selector, 1 ether, 0.001 ether, 1 ether
            )
        );
        entryPoint.runValidateOnly(paymaster, opB, 0.001 ether);
    }

    function test_WindowBoundaryRollover() public {
        // Spend at the last second of a day; one second later the quota is fresh.
        uint256 dayStart = (block.timestamp / 1 days) * 1 days;
        vm.warp(dayStart + 1 days - 1); // 23:59:59 of the current day
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        entryPoint.runSponsoredOp(paymaster, op, 0.9 ether, 0.9 ether);
        assertEq(paymaster.spentToday(userA), 0.9 ether, "spent at day end");
        // Still the same day one second earlier would NOT reset; roll exactly over.
        vm.warp(dayStart + 1 days); // 00:00:00 next day
        assertEq(paymaster.spentToday(userA), 0, "spent resets at midnight boundary");
        assertEq(paymaster.txsUsedToday(userA), 0, "tx counter resets at boundary");
        assertEq(paymaster.remainingToday(userA), DAILY_GAS_CAP, "full quota at boundary");
        entryPoint.runValidateOnly(paymaster, op, 1 ether);
    }

    function test_WindowDoesNotResetMidDay() public {
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        entryPoint.runSponsoredOp(paymaster, op, 0.5 ether, 0.5 ether);
        vm.warp(block.timestamp + 12 hours); // same day, 12h later
        assertEq(paymaster.spentToday(userA), 0.5 ether, "no reset mid-day");
        assertEq(paymaster.txsUsedToday(userA), 1, "tx counter persists mid-day");
    }

    function test_ReactivateAlreadyActivatedUser() public {
        assertTrue(paymaster.activated(userA), "activated in setup");
        // Re-activation is idempotent: no revert, stays activated.
        paymaster.activate(userA);
        assertTrue(paymaster.activated(userA), "still activated after re-activate");
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        entryPoint.runValidateOnly(paymaster, op, 0.1 ether);
    }

    function test_ZeroAddressGuards() public {
        vm.expectRevert(QuotaPaymaster.ZeroAddress.selector);
        paymaster.activate(address(0));

        vm.expectRevert(QuotaPaymaster.ZeroAddress.selector);
        paymaster.setTargetAllowed(address(0), true);

        address[] memory targets = new address[](1);
        targets[0] = address(0);
        vm.expectRevert(QuotaPaymaster.ZeroAddress.selector);
        paymaster.setTargetsAllowed(targets, true);

        vm.expectRevert(QuotaPaymaster.ZeroAddress.selector);
        paymaster.withdrawTo(payable(address(0)), 1 ether);

        vm.expectRevert(QuotaPaymaster.ZeroAddress.selector);
        paymaster.withdrawStake(payable(address(0)));

        vm.expectRevert(QuotaPaymaster.ZeroAddress.selector);
        paymaster.transferOwnership(address(0));
    }

    function test_OwnerOnlyAllPaths() public {
        vm.startPrank(attacker);
        vm.expectRevert(QuotaPaymaster.NotOwner.selector);
        paymaster.setTargetsAllowed(new address[](0), true);
        vm.expectRevert(QuotaPaymaster.NotOwner.selector);
        paymaster.setDemoPolicy();
        vm.expectRevert(QuotaPaymaster.NotOwner.selector);
        paymaster.addStake{value: 0}(0);
        vm.expectRevert(QuotaPaymaster.NotOwner.selector);
        paymaster.unlockStake();
        vm.expectRevert(QuotaPaymaster.NotOwner.selector);
        paymaster.withdrawStake(payable(attacker));
        vm.expectRevert(QuotaPaymaster.NotOwner.selector);
        paymaster.transferOwnership(attacker);
        vm.stopPrank();
    }

    function test_AnyoneCanDeposit() public {
        // deposit() is deliberately open: anyone may fund the sponsor.
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        paymaster.deposit{value: 0.5 ether}();
        assertEq(paymaster.sponsorDeposit(), 10.5 ether, "stranger deposit lands");
    }

    function test_WithdrawMoreThanDepositReverts() public {
        vm.expectRevert();
        paymaster.withdrawTo(payable(address(this)), 10 ether + 1);
    }

    function test_PostOpAccruesOnRevertedOpToo() public {
        // Gas is paid even when the UserOp reverts: postOp must still accrue.
        PackedUserOperation memory op = _op(userA, address(demo), _incrementCall());
        (bytes memory context,) = entryPoint.runValidateOnly(paymaster, op, 0.5 ether);
        entryPoint.callPostOp(paymaster, context, 0.3 ether, IPaymaster.PostOpMode.opReverted);
        assertEq(paymaster.spentToday(userA), 0.3 ether, "reverted op still costs gas");
        assertEq(paymaster.txsUsedToday(userA), 1, "reverted op still counts");
        assertEq(paymaster.spentGlobalToday(), 0.3 ether);
    }

    function test_SetDemoPolicy() public {
        paymaster.setPolicy(99 ether, 99, 99 ether);
        paymaster.setDemoPolicy();
        (uint256 gasCap, uint256 txCap, uint256 budget) = paymaster.policy();
        assertEq(gasCap, paymaster.DEMO_DAILY_GAS_CAP());
        assertEq(txCap, paymaster.DEMO_DAILY_TX_CAP());
        assertEq(budget, paymaster.DEMO_GLOBAL_DAILY_BUDGET());
        assertEq(gasCap, 0.005 ether, "demo gas cap");
        assertEq(txCap, 3, "demo tx quota");
        assertEq(budget, 0.02 ether, "demo global budget");
    }

    function test_QuotaOfFreshUserIsFull() public {
        (uint256 gasCap, uint256 txCap, uint256 spent, uint256 txCount, uint256 remainingGas, uint256 remainingTx) =
            paymaster.quotaOf(stranger);
        assertEq(spent, 0, "fresh user spent 0");
        assertEq(txCount, 0, "fresh user 0 txs");
        assertEq(remainingGas, gasCap, "fresh user full gas quota");
        assertEq(remainingTx, txCap, "fresh user full tx quota");
    }

    // ------------------------------------------------------------------------
    // Owner-only config / withdraw + deposit accounting
    // ------------------------------------------------------------------------

    function test_OwnerOnlyConfig() public {
        vm.prank(attacker);
        vm.expectRevert(QuotaPaymaster.NotOwner.selector);
        paymaster.setPolicy(1, 1, 1);

        vm.prank(attacker);
        vm.expectRevert(QuotaPaymaster.NotOwner.selector);
        paymaster.setTargetAllowed(address(demo), false);

        vm.prank(attacker);
        vm.expectRevert(QuotaPaymaster.NotOwner.selector);
        paymaster.withdrawTo(payable(attacker), 1 ether);

        // Owner can do all of them.
        paymaster.setPolicy(2 ether, 5, 20 ether);
        (uint256 gasCap, uint256 txCap, uint256 budget) = paymaster.policy();
        assertEq(gasCap, 2 ether);
        assertEq(txCap, 5);
        assertEq(budget, 20 ether);
        paymaster.setTargetAllowed(address(otherTarget), true);
        assertTrue(paymaster.allowedTargets(address(otherTarget)));
    }

    function test_DepositAccountingAndWithdraw() public {
        uint256 startDeposit = paymaster.sponsorDeposit();
        assertEq(startDeposit, 10 ether, "setup deposit");
        paymaster.deposit{value: 1 ether}();
        assertEq(paymaster.sponsorDeposit(), 11 ether, "deposit increases EntryPoint balance");

        uint256 ownerBefore = address(this).balance;
        paymaster.withdrawTo(payable(address(this)), 3 ether);
        assertEq(paymaster.sponsorDeposit(), 8 ether, "withdraw decreases deposit");
        assertEq(address(this).balance, ownerBefore + 3 ether, "owner receives withdrawn funds");
    }

    function test_PolicyView() public {
        (uint256 gasCap, uint256 txCap, uint256 budget) = paymaster.policy();
        assertEq(gasCap, DAILY_GAS_CAP);
        assertEq(txCap, DAILY_TX_CAP);
        assertEq(budget, GLOBAL_BUDGET);
    }

    // ------------------------------------------------------------------------
    // End-to-end: account -> paymaster -> demo target, via the mock EntryPoint
    // ------------------------------------------------------------------------

    function test_EndToEndSponsoredIncrement() public {
        SimpleAccountFactory factory = new SimpleAccountFactory(address(entryPoint));
        address ownerEoa = vm.addr(0xBEEF);
        SimpleAccount account = factory.createAccount(ownerEoa, 0);
        // The sponsor activates the new smart account once (Account A -> Account B).
        paymaster.activate(address(account));

        // Build a UserOp: account.execute(demo.increment()).
        PackedUserOperation memory op = _op(address(account), address(demo), _incrementCall());
        // Sign the userOpHash the way SimpleAccount expects (eth-signed).
        bytes32 userOpHash = entryPoint.getUserOpHash(op);
        bytes32 ethHash = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", userOpHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBEEF, ethHash);
        op.signature = abi.encodePacked(r, s, v);

        uint256 countBefore = demo.count();
        (uint256 accountVd, uint256 pmVd) =
            entryPoint.runFullOp(account, paymaster, op, 0.5 ether, 0.2 ether);
        assertEq(accountVd, 0, "account signature valid");
        assertTrue(pmVd != 0, "paymaster validation data set");
        assertEq(demo.count(), countBefore + 1, "demo counter incremented");
        assertEq(paymaster.spentToday(address(account)), 0.2 ether, "sponsor paid the gas");
        assertEq(paymaster.txCountToday(address(account)), 1);
    }

    // Allow this test contract to receive ETH (withdrawals pay it).
    receive() external payable {}
}
