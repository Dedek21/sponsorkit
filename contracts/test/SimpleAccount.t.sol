// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./TestBase.sol";
import {MockEntryPoint} from "./mocks/MockEntryPoint.sol";
import {SimpleAccount} from "../src/SimpleAccount.sol";
import {SimpleAccountFactory} from "../src/SimpleAccountFactory.sol";
import {DemoTarget} from "../src/DemoTarget.sol";
import {PackedUserOperation} from "../src/interfaces/IEntryPoint.sol";

contract SimpleAccountTest is TestBase {
    MockEntryPoint internal entryPoint;
    SimpleAccountFactory internal factory;

    uint256 internal constant OWNER_PK = 0xBEEF;
    address internal ownerEoa;

    function setUp() public {
        entryPoint = new MockEntryPoint();
        factory = new SimpleAccountFactory(address(entryPoint));
        ownerEoa = vm.addr(OWNER_PK);
    }

    function _op(address sender) internal pure returns (PackedUserOperation memory) {
        return PackedUserOperation({
            sender: sender,
            nonce: 0,
            initCode: "",
            callData: "",
            accountGasLimits: bytes32(0),
            preVerificationGas: 0,
            gasFees: bytes32(0),
            paymasterAndData: "",
            signature: ""
        });
    }

    function test_FactoryCounterfactualAddress() public {
        address predicted = factory.getAddress(ownerEoa, 0);
        assertTrue(predicted != address(0), "predicted address set");
        assertEq(predicted.code.length, 0, "no code before creation");
        SimpleAccount account = factory.createAccount(ownerEoa, 0);
        assertEq(address(account), predicted, "createAccount matches getAddress");
        assertEq(account.owner(), ownerEoa, "owner set on init");
        // Second call returns the same account without re-initializing.
        SimpleAccount again = factory.createAccount(ownerEoa, 0);
        assertEq(address(again), predicted, "idempotent createAccount");
        assertEq(again.owner(), ownerEoa, "owner unchanged");
    }

    function test_FactoryDifferentSaltsDifferentAddresses() public {
        address a0 = factory.getAddress(ownerEoa, 0);
        address a1 = factory.getAddress(ownerEoa, 1);
        address b0 = factory.getAddress(address(0x1234), 0);
        assertTrue(a0 != a1, "salt changes address");
        assertTrue(a0 != b0, "owner changes address");
    }

    function test_AccountExecuteAsOwner() public {
        SimpleAccount account = factory.createAccount(ownerEoa, 0);
        DemoTarget demo = new DemoTarget();
        vm.prank(ownerEoa);
        account.execute(address(demo), 0, abi.encodeWithSelector(DemoTarget.increment.selector));
        assertEq(demo.count(), 1, "owner execute works");
    }

    function test_AccountExecuteRejectsStranger() public {
        SimpleAccount account = factory.createAccount(ownerEoa, 0);
        DemoTarget demo = new DemoTarget();
        vm.prank(address(0xDEAD));
        vm.expectRevert(SimpleAccount.NotEntryPointOrOwner.selector);
        account.execute(address(demo), 0, abi.encodeWithSelector(DemoTarget.increment.selector));
    }

    function test_AccountValidateUserOpGoodSignature() public {
        SimpleAccount account = factory.createAccount(ownerEoa, 0);
        PackedUserOperation memory op = _op(address(account));
        bytes32 userOpHash = entryPoint.getUserOpHash(op);
        bytes32 ethHash = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", userOpHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(OWNER_PK, ethHash);
        op.signature = abi.encodePacked(r, s, v);
        uint256 vd = entryPoint.callValidateUserOp(account, op, 0);
        assertEq(vd, 0, "good signature validates");
    }

    function test_AccountValidateUserOpBadSignature() public {
        SimpleAccount account = factory.createAccount(ownerEoa, 0);
        PackedUserOperation memory op = _op(address(account));
        bytes32 userOpHash = entryPoint.getUserOpHash(op);
        bytes32 ethHash = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", userOpHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xCAFE, ethHash); // wrong signer
        op.signature = abi.encodePacked(r, s, v);
        uint256 vd = entryPoint.callValidateUserOp(account, op, 0);
        assertEq(vd, 1, "bad signature returns SIG_VALIDATION_FAILED");
    }

    function test_AccountValidateUserOpOnlyEntryPoint() public {
        SimpleAccount account = factory.createAccount(ownerEoa, 0);
        PackedUserOperation memory op = _op(address(account));
        vm.expectRevert(SimpleAccount.NotEntryPoint.selector);
        account.validateUserOp(op, bytes32(0), 0);
    }

    function test_AccountReceivesEthAndPaysPrefund() public {
        SimpleAccount account = factory.createAccount(ownerEoa, 0);
        vm.deal(address(account), 5 ether);
        PackedUserOperation memory op = _op(address(account));
        bytes32 userOpHash = entryPoint.getUserOpHash(op);
        bytes32 ethHash = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", userOpHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(OWNER_PK, ethHash);
        op.signature = abi.encodePacked(r, s, v);
        uint256 entryBefore = address(entryPoint).balance;
        entryPoint.callValidateUserOp(account, op, 1 ether);
        assertEq(address(entryPoint).balance, entryBefore + 1 ether, "prefund paid to EntryPoint");
        assertEq(address(account).balance, 4 ether, "account debited");
    }

    receive() external payable {}
}
