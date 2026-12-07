// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// src/interfaces/IEntryPoint.sol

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
library ValidationDataLib {
    function pack(uint48 validAfter, uint48 validUntil) internal pure returns (uint256) {
        // aggregator = address(0) (low 160 bits) => no signature aggregation.
        return (uint256(validAfter) << 160) | (uint256(validUntil) << 208);
    }

    function unpack(uint256 validationData)
        internal
        pure
        returns (address aggregator, uint48 validAfter, uint48 validUntil)
    {
        aggregator = address(uint160(validationData));
        validAfter = uint48(validationData >> 160);
        validUntil = uint48(validationData >> 208);
    }
}

// src/QuotaPaymaster.sol

/// @title QuotaPaymaster — willPay sponsor policy contract (ERC-4337 v0.7 Paymaster).
/// @notice Track 1 ("Custom willPay Policy Contract") for the Pharos
///         "Build Gasless on Pharos" challenge. This is a standalone sponsor
///         policy contract: it implements the willPay(...) decision — in
///         EIP-4337 v0.7 Paymaster style as validatePaymasterUserOp — is
///         funded with an EntryPoint deposit, and is attached to EntryPoint
///         as the paymaster of sponsored UserOps. Its custom rules change
///         sponsorship outcomes: an activated user inside quota gets sponsored,
///         anyone else (or any over-quota call) is refused on-chain.
///
///         Activation model ("activate once, run gasless afterwards"): the
///         sponsor/owner (Account A, holds PHRS) calls activate(user) once;
///         the sponsored user (Account B, 0 PHRS) then runs gasless UserOps
///         until its quota is exhausted. Activation is separate from funding.
///
///         Quota rules enforced in willPay (validatePaymasterUserOp), which
///         REVERTS (refuses sponsorship) when:
///           * the user was never activated,
///           * the call target is not allowlisted, or the account's callData
///             selector is not execute/executeBatch (cannot determine target),
///           * the user's daily tx count would exceed the per-user quota
///             (default demo policy: 3 sponsored tx per user per 24h),
///           * the user's daily gas spend + maxCost would exceed their daily cap,
///           * the global daily spend + maxCost would exceed the global budget.
///         postOp accrues the ACTUAL gas cost (not maxCost) to the user and the
///         global bucket, and emits Sponsored. Daily windows are keyed by
///         block.timestamp / 1 days and reset lazily.
///
/// @dev NOTE on context: postOp receives no userOpHash/sender in EntryPoint
///      v0.7, so per-user attribution in postOp is only possible via the
///      context returned by validatePaymasterUserOp. This paymaster therefore
///      returns context = abi.encode(user, target) — a minimal, non-empty
///      context — instead of empty bytes. Without it, postOp accounting
///      (the whole point of the quota) would be impossible.
contract QuotaPaymaster is IPaymaster {
    IEntryPoint public immutable entryPoint;
    address public owner;

    /// @notice How long a successful validation stays usable by a bundler.
    uint256 public constant VALIDITY_WINDOW = 600; // 10 minutes

    /// @notice Demo policy defaults (Track 1 headline boundaries): 3 sponsored
    ///         tx per user per 24h, 0.005 PHRS gas per user per day, 0.02 PHRS
    ///         global sponsor budget per day. See setDemoPolicy().
    uint256 public constant DEMO_DAILY_GAS_CAP = 0.005 ether;
    uint256 public constant DEMO_DAILY_TX_CAP = 3;
    uint256 public constant DEMO_GLOBAL_DAILY_BUDGET = 0.02 ether;

    /// @notice Selectors of the SimpleAccount calls this paymaster understands.
    bytes4 public constant EXECUTE_SELECTOR = bytes4(keccak256("execute(address,uint256,bytes)"));
    bytes4 public constant EXECUTE_BATCH_SELECTOR =
        bytes4(keccak256("executeBatch(address[],uint256[],bytes[])"));

    struct Policy {
        uint256 dailyGasCap; // wei of gas a single user may burn per day
        uint256 dailyTxCap; // UserOps a single user may run per day
        uint256 globalDailyBudget; // wei of gas the sponsor pays per day, all users
    }

    Policy public policy;

    /// @notice Contracts sponsored calls are allowed to touch (e.g. DemoTarget, USDC).
    mapping(address => bool) public allowedTargets;

    /// @notice Users the sponsor has activated (one paid activation unlocks
    ///         gasless UserOps for that user until its quota is exhausted).
    mapping(address => bool) public activated;

    struct DayUsage {
        uint64 day; // block.timestamp / 1 days
        uint256 spent; // wei of gas accrued that day
        uint256 txCount; // UserOps accrued that day
    }

    mapping(address => DayUsage) internal _userUsage;
    DayUsage internal _globalUsage;

    event Sponsored(address indexed user, address indexed target, uint256 actualGasCost, PostOpMode mode);
    event Activated(address indexed user);
    event PolicyUpdated(uint256 dailyGasCap, uint256 dailyTxCap, uint256 globalDailyBudget);
    event TargetAllowed(address indexed target, bool allowed);
    event DepositReceived(address indexed from, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner();
    error NotEntryPoint();
    error ZeroAddress();
    error NotActivated(address user);
    error TargetNotAllowed(address target);
    error UnknownCallSelector(bytes4 selector);
    error MalformedCallData();
    error DailyGasCapExceeded(address user, uint256 spent, uint256 maxCost, uint256 cap);
    error QuotaExceeded(address user, uint256 txsUsed, uint256 cap);
    error GlobalBudgetExceeded(uint256 spent, uint256 maxCost, uint256 budget);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyEntryPoint() {
        if (msg.sender != address(entryPoint)) revert NotEntryPoint();
        _;
    }

    /// @notice Deploy the willPay policy contract.
    /// @param _entryPoint EntryPoint v0.7 this paymaster is attached to.
    /// @param _owner Sponsor/owner (Account A): configures policy, activates
    ///        users, and is the only account that can withdraw the deposit.
    /// @param _policy Initial quota policy (see Policy struct).
    constructor(address _entryPoint, address _owner, Policy memory _policy) {
        entryPoint = IEntryPoint(_entryPoint);
        owner = _owner;
        policy = _policy;
        emit PolicyUpdated(_policy.dailyGasCap, _policy.dailyTxCap, _policy.globalDailyBudget);
        emit OwnershipTransferred(address(0), _owner);
    }

    // ------------------------------------------------------------------------
    // Owner policy config
    // ------------------------------------------------------------------------

    /// @notice Set the full quota policy in one call (the policy-config API).
    /// @param dailyGasCap Wei of gas one user may burn per day.
    /// @param dailyTxCap Sponsored UserOps one user may run per day.
    /// @param globalDailyBudget Wei of gas the sponsor pays per day, all users.
    function setPolicy(uint256 dailyGasCap, uint256 dailyTxCap, uint256 globalDailyBudget) external onlyOwner {
        policy = Policy(dailyGasCap, dailyTxCap, globalDailyBudget);
        emit PolicyUpdated(dailyGasCap, dailyTxCap, globalDailyBudget);
    }

    /// @notice Set the documented demo policy in one call: 3 sponsored tx per
    ///         user per 24h, 0.005 PHRS gas per user per day, 0.02 PHRS global
    ///         budget per day. The fastest path for another builder to reuse
    ///         this paymaster with the judged boundaries.
    function setDemoPolicy() external onlyOwner {
        policy = Policy(DEMO_DAILY_GAS_CAP, DEMO_DAILY_TX_CAP, DEMO_GLOBAL_DAILY_BUDGET);
        emit PolicyUpdated(DEMO_DAILY_GAS_CAP, DEMO_DAILY_TX_CAP, DEMO_GLOBAL_DAILY_BUDGET);
    }

    /// @notice Allow or disallow one call target for sponsored UserOps.
    function setTargetAllowed(address target, bool allowed) external onlyOwner {
        if (target == address(0)) revert ZeroAddress();
        allowedTargets[target] = allowed;
        emit TargetAllowed(target, allowed);
    }

    /// @notice Allowlist several targets in one tx (saves gas on the tight faucet budget).
    function setTargetsAllowed(address[] calldata targets, bool allowed) external onlyOwner {
        for (uint256 i = 0; i < targets.length; i++) {
            if (targets[i] == address(0)) revert ZeroAddress();
            allowedTargets[targets[i]] = allowed;
            emit TargetAllowed(targets[i], allowed);
        }
    }

    /// @notice Activate a user once: the sponsor (owner, Account A) unlocks
    ///         gasless UserOps for this user (Account B). Separate from funding.
    ///         Re-activating an already-activated user is a no-op (still emits).
    function activate(address user) external onlyOwner {
        if (user == address(0)) revert ZeroAddress();
        activated[user] = true;
        emit Activated(user);
    }

    /// @notice Hand the sponsor role (policy, activation, withdrawal) to a new owner.
    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    // ------------------------------------------------------------------------
    // Funding (EntryPoint deposit) — deposit is open, withdrawal is owner-only
    // ------------------------------------------------------------------------

    /// @notice Fund the sponsor: forwards msg.value into this paymaster's
    ///         EntryPoint deposit, which is what actually pays for UserOps.
    function deposit() external payable {
        entryPoint.depositTo{value: msg.value}(address(this));
        emit DepositReceived(msg.sender, msg.value);
    }

    /// @notice Stake in the EntryPoint (optional; some bundlers prefer staked paymasters).
    function addStake(uint32 unstakeDelaySec) external payable onlyOwner {
        entryPoint.addStake{value: msg.value}(unstakeDelaySec);
    }

    /// @notice Begin the EntryPoint stake unlock delay.
    function unlockStake() external onlyOwner {
        entryPoint.unlockStake();
    }

    /// @notice Withdraw the EntryPoint stake after the unlock delay.
    /// @param to Address receiving the stake. Must not be the zero address.
    function withdrawStake(address payable to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        entryPoint.withdrawStake(to);
    }

    /// @notice Pull EntryPoint deposit back out to `to`. Owner only.
    /// @param to Address receiving the withdrawn deposit. Must not be the zero address.
    /// @param amount Wei of deposit to withdraw.
    function withdrawTo(address payable to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        entryPoint.withdrawTo(to, amount);
        emit Withdrawn(to, amount);
    }

    // ------------------------------------------------------------------------
    // IPaymaster v0.7
    // ------------------------------------------------------------------------

    /// @notice willPay(...) decision (EIP-4337 v0.7 Paymaster style).
    ///         Called by EntryPoint during UserOp validation. Returns a
    ///         validity window (10 min) and a context encoding (user, target)
    ///         for postOp accounting. REVERTS to refuse sponsorship.
    /// @param userOp The UserOp asking for sponsorship.
    /// @param maxCost Worst-case gas cost (wei) EntryPoint would charge the sponsor.
    /// @return context abi.encode(user, firstTarget) for postOp.
    /// @return validationData Packed (validAfter=now, validUntil=now+600s).
    function validatePaymasterUserOp(PackedUserOperation calldata userOp, bytes32 /*userOpHash*/, uint256 maxCost)
        external
        override
        onlyEntryPoint
        returns (bytes memory context, uint256 validationData)
    {
        address user = userOp.sender;
        // willPay decision, step 1: only activated users are sponsored.
        if (!activated[user]) revert NotActivated(user);
        address[] memory targets = _decodeTargets(userOp.callData);
        for (uint256 i = 0; i < targets.length; i++) {
            if (!allowedTargets[targets[i]]) revert TargetNotAllowed(targets[i]);
        }

        (uint256 spent, uint256 txCount) = _usageOf(user);
        if (spent + maxCost > policy.dailyGasCap) {
            revert DailyGasCapExceeded(user, spent, maxCost, policy.dailyGasCap);
        }
        if (txCount + 1 > policy.dailyTxCap) {
            revert QuotaExceeded(user, txCount, policy.dailyTxCap);
        }
        (uint256 globalSpent,) = _usageOf(address(0));
        if (globalSpent + maxCost > policy.globalDailyBudget) {
            revert GlobalBudgetExceeded(globalSpent, maxCost, policy.globalDailyBudget);
        }

        // Context carries the attribution postOp needs (see contract notice).
        context = abi.encode(user, targets[0]);
        validationData = ValidationDataLib.pack(uint48(block.timestamp), uint48(block.timestamp + VALIDITY_WINDOW));
    }

    /// @notice Called by EntryPoint after the UserOp executes. Accrues the
    ///         ACTUAL gas cost to the user's daily bucket and the global
    ///         bucket (all modes: gas is paid even when the UserOp reverts),
    ///         and emits Sponsored.
    /// @param mode Whether the UserOp succeeded, reverted, or postOp itself reverted.
    /// @param context abi.encode(user, target) from validatePaymasterUserOp.
    /// @param actualGasCost Wei actually charged to the sponsor deposit.
    function postOp(PostOpMode mode, bytes calldata context, uint256 actualGasCost, uint256 /*actualUserOpFeePerGas*/)
        external
        override
        onlyEntryPoint
    {
        (address user, address target) = abi.decode(context, (address, address));
        _accrue(user, actualGasCost);
        emit Sponsored(user, target, actualGasCost, mode);
    }

    // ------------------------------------------------------------------------
    // Views for judges / dashboard
    // ------------------------------------------------------------------------

    /// @notice Full quota snapshot for a user.
    function quotaOf(address user)
        external
        view
        returns (
            uint256 gasCap,
            uint256 txCap,
            uint256 spent,
            uint256 txCount,
            uint256 remainingGas,
            uint256 remainingTx
        )
    {
        gasCap = policy.dailyGasCap;
        txCap = policy.dailyTxCap;
        (spent, txCount) = _usageOf(user);
        remainingGas = spent >= gasCap ? 0 : gasCap - spent;
        remainingTx = txCount >= txCap ? 0 : txCap - txCount;
    }

    /// @notice Wei of gas this user has burned today (0 after the daily window rolls).
    function spentToday(address user) external view returns (uint256 spent) {
        (spent,) = _usageOf(user);
    }

    /// @notice UserOps this user has run today.
    function txCountToday(address user) external view returns (uint256 txCount) {
        (, txCount) = _usageOf(user);
    }

    /// @notice Sponsored txs this user has used today (headline quota counter).
    function txsUsedToday(address user) external view returns (uint256 txCount) {
        (, txCount) = _usageOf(user);
    }

    /// @notice Wei of gas the sponsor has paid today, all users.
    function spentGlobalToday() external view returns (uint256 spent) {
        (spent,) = _usageOf(address(0));
    }

    /// @notice Wei of global daily sponsor budget still available today.
    function remainingGlobalToday() external view returns (uint256) {
        (uint256 spent,) = _usageOf(address(0));
        return spent >= policy.globalDailyBudget ? 0 : policy.globalDailyBudget - spent;
    }

    /// @notice Wei of daily gas quota this user still has.
    function remainingToday(address user) external view returns (uint256) {
        (uint256 spent,) = _usageOf(user);
        return spent >= policy.dailyGasCap ? 0 : policy.dailyGasCap - spent;
    }

    /// @notice EntryPoint deposit backing sponsorship.
    function sponsorDeposit() external view returns (uint256) {
        return entryPoint.balanceOf(address(this));
    }

    // ------------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------------

    function _today() internal view returns (uint64) {
        return uint64(block.timestamp / 1 days);
    }

    /// @dev address(0) is the global bucket; any other address is a user bucket.
    function _usageOf(address user) internal view returns (uint256 spent, uint256 txCount) {
        DayUsage memory u = user == address(0) ? _globalUsage : _userUsage[user];
        if (u.day == _today()) {
            spent = u.spent;
            txCount = u.txCount;
        }
    }

    function _accrue(address user, uint256 gasCost) internal {
        uint64 today = _today();
        DayUsage storage u = _userUsage[user];
        if (u.day != today) {
            u.day = today;
            u.spent = 0;
            u.txCount = 0;
        }
        u.spent += gasCost;
        u.txCount += 1;

        DayUsage storage g = _globalUsage;
        if (g.day != today) {
            g.day = today;
            g.spent = 0;
            g.txCount = 0;
        }
        g.spent += gasCost;
        g.txCount += 1;
    }

    /// @notice Extract the destination contract(s) of the account's call.
    ///         Only SimpleAccount execute/executeBatch shapes are understood;
    ///         anything else is refused (we cannot prove its target is allowed).
    function _decodeTargets(bytes calldata callData) internal pure returns (address[] memory targets) {
        if (callData.length < 4) revert UnknownCallSelector(bytes4(0));
        bytes4 sel;
        assembly {
            sel := calldataload(callData.offset)
        }
        if (sel == EXECUTE_SELECTOR) {
            if (callData.length < 36) revert MalformedCallData();
            targets = new address[](1);
            bytes memory cd = callData;
            address target;
            assembly {
                target := mload(add(cd, 36))
            }
            targets[0] = target;
        } else if (sel == EXECUTE_BATCH_SELECTOR) {
            (address[] memory dests,,) = abi.decode(callData[4:], (address[], uint256[], bytes[]));
            targets = dests;
        } else {
            revert UnknownCallSelector(sel);
        }
    }
}

