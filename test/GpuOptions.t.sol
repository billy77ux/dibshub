// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {GpuOptions} from "../src/GpuOptions.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

/// @dev Like real USDC, reverts on transfers involving a blocked account.
contract BlockableUSDC is MockUSDC {
    mapping(address => bool) public blocked;

    function setBlocked(address account, bool value) external {
        blocked[account] = value;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!blocked[from] && !blocked[to], "blocked");
        super._update(from, to, value);
    }
}

/// @dev Calls back into the hub during an outgoing transfer.
contract ReentrantUSDC is MockUSDC {
    address public target;
    bytes public data;
    bool public attempted;
    bool public succeeded;

    function arm(address target_, bytes calldata data_) external {
        target = target_;
        data = data_;
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        if (target != address(0) && !attempted) {
            attempted = true;
            (succeeded,) = target.call(data);
        }
        return super.transfer(to, value);
    }
}

contract GpuOptionsTest is Test {
    uint256 internal constant RENTAL = 100e6;
    uint256 internal constant FEE = 5e6;
    uint256 internal constant DEPOSIT = 20e6;
    uint256 internal constant TOTAL = RENTAL + FEE + DEPOSIT;
    uint256 internal constant FUNDS = 1_000_000e6;
    uint64 internal constant DURATION = 4 hours;
    bytes32 internal constant GPU = keccak256("GPU-1");

    address internal admin = makeAddr("admin");
    address internal reporter = makeAddr("reporter");
    address internal operator = makeAddr("operator");
    address internal buyer = makeAddr("buyer");
    address internal stranger = makeAddr("stranger");

    BlockableUSDC internal usdc;
    GpuOptions internal hub;
    uint64 internal start;
    uint64 internal end;

    function setUp() public {
        vm.warp(1_800_000_000);
        start = uint64(block.timestamp + 1 days);
        end = start + DURATION;

        usdc = new BlockableUSDC();
        hub = new GpuOptions(usdc, admin, reporter);
        vm.prank(admin);
        hub.setOperatorApproval(operator, true);

        _fund(operator);
        _fund(buyer);
        _fund(stranger);
    }

    // ---------------------------------------------------------------- helpers

    function _fund(address account) internal {
        usdc.mint(account, FUNDS);
        vm.prank(account);
        usdc.approve(address(hub), type(uint256).max);
    }

    function _open() internal returns (uint256 id) {
        vm.prank(operator);
        id = hub.createOffer(GPU, RENTAL, FEE, start, end);
    }

    function _reserved() internal returns (uint256 id) {
        id = _open();
        vm.prank(buyer);
        hub.reserve(id);
    }

    function _redeemed() internal returns (uint256 id) {
        id = _reserved();
        vm.prank(buyer);
        hub.redeem(id);
    }

    function _active() internal returns (uint256 id) {
        id = _redeemed();
        vm.warp(start);
        vm.prank(reporter);
        hub.confirmDelivery(id);
    }

    function _assertState(uint256 id, GpuOptions.OfferState state, GpuOptions.Outcome outcome) internal view {
        GpuOptions.Offer memory o = hub.getOffer(id);
        assertEq(uint8(o.state), uint8(state), "state");
        assertEq(uint8(o.outcome), uint8(outcome), "outcome");
    }

    /// @dev Checks what each side ended up with, given what each had paid in, and that nothing is left behind.
    function _assertReceived(uint256 operatorGot, uint256 buyerGot) internal view {
        assertEq(usdc.balanceOf(operator), FUNDS - DEPOSIT + operatorGot, "operator payout");
        assertEq(usdc.balanceOf(buyer), FUNDS - FEE - RENTAL + buyerGot, "buyer payout");
        assertEq(usdc.balanceOf(address(hub)), 0, "dust");
    }

    function _expectInvalidState(uint256 id, GpuOptions.OfferState state) internal {
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.InvalidState.selector, id, state));
    }

    /// @dev Every action must revert once an offer is in a terminal state.
    function _assertTerminal(uint256 id, GpuOptions.OfferState state) internal {
        uint256 balance = usdc.balanceOf(address(hub));
        uint256[3] memory times = [uint256(start) - 1, uint256(start) + 1, uint256(end) + 2 hours];
        for (uint256 i; i < times.length; ++i) {
            vm.warp(times[i]);
            _expectInvalidState(id, state);
            vm.prank(operator);
            hub.cancelOffer(id);
            _expectInvalidState(id, state);
            vm.prank(stranger);
            hub.reserve(id);
            _expectInvalidState(id, state);
            vm.prank(buyer);
            hub.redeem(id);
            _expectInvalidState(id, state);
            vm.prank(reporter);
            hub.confirmDelivery(id);
            _expectInvalidState(id, state);
            vm.prank(reporter);
            hub.reportFailure(id, start);
            _expectInvalidState(id, state);
            hub.settleNotRedeemed(id);
            _expectInvalidState(id, state);
            hub.settleNotDelivered(id);
            _expectInvalidState(id, state);
            vm.prank(reporter);
            hub.settleCompleted(id);
        }
        assertEq(usdc.balanceOf(address(hub)), balance);
    }

    // ---------------------------------------------------------------- construction and admin

    function test_Constructor_SetsConfiguration() public view {
        assertEq(address(hub.token()), address(usdc));
        assertEq(hub.owner(), admin);
        assertEq(hub.reporter(), reporter);
        assertEq(hub.depositBps(), 2_000);
        assertEq(usdc.decimals(), 6);
    }

    function test_Constructor_RevertsOnZeroAddresses() public {
        vm.expectRevert(GpuOptions.ZeroAddress.selector);
        new GpuOptions(IERC20(address(0)), admin, reporter);
        vm.expectRevert(GpuOptions.ZeroAddress.selector);
        new GpuOptions(usdc, admin, address(0));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new GpuOptions(usdc, address(0), reporter);
    }

    function test_Admin_OnlyOwner() public {
        bytes memory err = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger);
        vm.startPrank(stranger);
        vm.expectRevert(err);
        hub.setOperatorApproval(stranger, true);
        vm.expectRevert(err);
        hub.setReporter(stranger);
        vm.expectRevert(err);
        hub.setDepositBps(0);
        vm.expectRevert(err);
        hub.renounceOwnership();
        vm.stopPrank();
    }

    function test_Admin_RejectsZeroAddresses() public {
        vm.startPrank(admin);
        vm.expectRevert(GpuOptions.ZeroAddress.selector);
        hub.setOperatorApproval(address(0), true);
        vm.expectRevert(GpuOptions.ZeroAddress.selector);
        hub.setReporter(address(0));
        vm.stopPrank();
    }

    function test_Admin_OwnershipTransferIsTwoStep() public {
        vm.prank(admin);
        hub.transferOwnership(stranger);
        assertEq(hub.owner(), admin);
        vm.prank(stranger);
        hub.acceptOwnership();
        assertEq(hub.owner(), stranger);
    }

    function test_Admin_CannotRenounceOwnership() public {
        vm.prank(admin);
        vm.expectRevert(GpuOptions.RenounceDisabled.selector);
        hub.renounceOwnership();
    }

    function test_Admin_EmitsEvents() public {
        vm.startPrank(admin);
        vm.expectEmit(address(hub));
        emit GpuOptions.OperatorApprovalUpdated(stranger, true);
        hub.setOperatorApproval(stranger, true);
        vm.expectEmit(address(hub));
        emit GpuOptions.ReporterUpdated(reporter, stranger);
        hub.setReporter(stranger);
        vm.expectEmit(address(hub));
        emit GpuOptions.DepositBpsUpdated(2_000, 3_000);
        hub.setDepositBps(3_000);
        vm.stopPrank();
    }

    function test_Admin_ReplacedReporterLosesAccess() public {
        uint256 id = _redeemed();
        vm.prank(admin);
        hub.setReporter(stranger);
        vm.warp(start);
        vm.prank(reporter);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.NotReporter.selector, reporter));
        hub.confirmDelivery(id);
        vm.prank(stranger);
        hub.confirmDelivery(id);
    }

    // ---------------------------------------------------------------- operator allowlist

    function test_CreateOffer_StoresEverythingAndTakesDeposit() public {
        vm.expectEmit(address(hub));
        emit GpuOptions.OfferCreated(1, operator, GPU, RENTAL, FEE, DEPOSIT, 2_000, start, end);
        uint256 id = _open();

        GpuOptions.Offer memory o = hub.getOffer(id);
        assertEq(id, 1);
        assertEq(hub.offerCount(), 1);
        assertEq(o.operator, operator);
        assertEq(o.buyer, address(0));
        assertEq(o.gpuId, GPU);
        assertEq(o.startTime, start);
        assertEq(o.endTime, end);
        assertEq(o.rentalPrice, RENTAL);
        assertEq(o.reservationFee, FEE);
        assertEq(o.deposit, DEPOSIT);
        assertEq(o.depositBps, 2_000);
        _assertState(id, GpuOptions.OfferState.Open, GpuOptions.Outcome.None);
        assertEq(usdc.balanceOf(address(hub)), DEPOSIT);
    }

    function test_CreateOffer_RevertsWhenOperatorNotApproved() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.OperatorNotApproved.selector, stranger));
        hub.createOffer(GPU, RENTAL, FEE, start, end);
    }

    function test_CreateOffer_RevertsOnBadInput() public {
        uint64 nowTs = uint64(block.timestamp);
        vm.startPrank(operator);
        vm.expectRevert(GpuOptions.ZeroGpuId.selector);
        hub.createOffer(bytes32(0), RENTAL, FEE, start, end);
        vm.expectRevert(GpuOptions.ZeroRentalPrice.selector);
        hub.createOffer(GPU, 0, FEE, start, end);
        vm.expectRevert(GpuOptions.ZeroReservationFee.selector);
        hub.createOffer(GPU, RENTAL, 0, start, end);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.InvalidWindow.selector, nowTs, end));
        hub.createOffer(GPU, RENTAL, FEE, nowTs, end);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.InvalidWindow.selector, start, start));
        hub.createOffer(GPU, RENTAL, FEE, start, start);
        // One second into the future is enough.
        hub.createOffer(GPU, RENTAL, FEE, nowTs + 1, nowTs + 2);
        vm.stopPrank();
    }

    function test_CreateOffer_RevertsWithoutAllowance() public {
        vm.startPrank(operator);
        usdc.approve(address(hub), DEPOSIT - 1);
        vm.expectRevert();
        hub.createOffer(GPU, RENTAL, FEE, start, end);
        vm.stopPrank();
        assertEq(hub.offerCount(), 0);
    }

    function test_RevokedOperator_CannotCreateButExistingOfferSettles() public {
        uint256 id = _open();
        vm.prank(admin);
        hub.setOperatorApproval(operator, false);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.OperatorNotApproved.selector, operator));
        hub.createOffer(GPU, RENTAL, FEE, start, end);

        vm.startPrank(buyer);
        hub.reserve(id);
        hub.redeem(id);
        vm.stopPrank();
        vm.warp(start);
        vm.startPrank(reporter);
        hub.confirmDelivery(id);
        vm.warp(end);
        hub.settleCompleted(id);
        vm.stopPrank();
        _assertReceived(TOTAL, 0);
    }

    function test_RevokedOperator_CanStillReclaimDeposit() public {
        uint256 id = _open();
        vm.prank(admin);
        hub.setOperatorApproval(operator, false);
        vm.prank(operator);
        hub.cancelOffer(id);
        assertEq(usdc.balanceOf(operator), FUNDS);
    }

    // ---------------------------------------------------------------- deposit rate

    function test_DepositBps_ChangeOnlyAffectsNewOffers() public {
        uint256 oldId = _reserved();
        vm.prank(admin);
        hub.setDepositBps(5_000);
        uint256 newId = _open();

        assertEq(hub.getOffer(oldId).deposit, DEPOSIT);
        assertEq(hub.getOffer(oldId).depositBps, 2_000);
        assertEq(hub.getOffer(newId).deposit, 50e6);
        assertEq(hub.getOffer(newId).depositBps, 5_000);

        // The old offer pays out its original deposit.
        uint256 before = usdc.balanceOf(operator);
        vm.warp(start);
        hub.settleNotRedeemed(oldId);
        assertEq(usdc.balanceOf(operator) - before, FEE + DEPOSIT);
        assertEq(usdc.balanceOf(address(hub)), 50e6);
    }

    function test_DepositBps_Bounds() public {
        vm.startPrank(admin);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.DepositBpsTooHigh.selector, uint16(10_001)));
        hub.setDepositBps(10_001);
        hub.setDepositBps(10_000);
        assertEq(hub.requiredDeposit(RENTAL), RENTAL);
        hub.setDepositBps(0);
        vm.stopPrank();

        uint256 id = _open();
        assertEq(hub.getOffer(id).deposit, 0);
        vm.prank(operator);
        hub.cancelOffer(id);
        assertEq(usdc.balanceOf(operator), FUNDS);
    }

    // ---------------------------------------------------------------- unreserved offers

    function test_Cancel_BeforeStart() public {
        uint256 id = _open();
        vm.expectEmit(address(hub));
        emit GpuOptions.OfferCancelled(id, operator, DEPOSIT);
        vm.expectEmit(address(hub));
        emit GpuOptions.PayoutSent(id, operator, DEPOSIT);
        vm.prank(operator);
        hub.cancelOffer(id);
        assertEq(usdc.balanceOf(operator), FUNDS);
        assertEq(usdc.balanceOf(address(hub)), 0);
        _assertTerminal(id, GpuOptions.OfferState.Cancelled);
    }

    function test_Cancel_AfterStartWhenUnreserved() public {
        uint256 id = _open();
        vm.warp(end + 1 days);
        vm.prank(operator);
        hub.cancelOffer(id);
        assertEq(usdc.balanceOf(operator), FUNDS);
    }

    function test_Cancel_OnlyOperator() public {
        uint256 id = _open();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.NotOperator.selector, stranger));
        hub.cancelOffer(id);
    }

    function test_Cancel_RevertsOnceReserved() public {
        uint256 id = _reserved();
        _expectInvalidState(id, GpuOptions.OfferState.Reserved);
        vm.prank(operator);
        hub.cancelOffer(id);
    }

    // ---------------------------------------------------------------- reserve and redeem

    function test_Reserve_TakesFeeAndRecordsBuyer() public {
        uint256 id = _open();
        assertTrue(hub.isReservable(id));
        vm.expectEmit(address(hub));
        emit GpuOptions.OfferReserved(id, buyer, operator, FEE);
        vm.prank(buyer);
        hub.reserve(id);
        assertFalse(hub.isReservable(id));
        assertEq(hub.getOffer(id).buyer, buyer);
        assertEq(usdc.balanceOf(address(hub)), DEPOSIT + FEE);
    }

    function test_Reserve_TimeBoundary() public {
        uint256 id = _open();
        vm.warp(start);
        assertFalse(hub.isReservable(id));
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.WindowAlreadyStarted.selector, uint256(start)));
        hub.reserve(id);
        vm.warp(start - 1);
        vm.prank(buyer);
        hub.reserve(id);
    }

    function test_Reserve_RevertsForUnknownOffer() public {
        _expectInvalidState(99, GpuOptions.OfferState.None);
        vm.prank(buyer);
        hub.reserve(99);
    }

    function test_NoReselling_SecondBuyerCannotTakeOverReservation() public {
        uint256 id = _reserved();
        _expectInvalidState(id, GpuOptions.OfferState.Reserved);
        vm.prank(stranger);
        hub.reserve(id);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.NotBuyer.selector, stranger));
        hub.redeem(id);
        assertEq(hub.getOffer(id).buyer, buyer);
        assertEq(usdc.balanceOf(stranger), FUNDS);
    }

    function test_Redeem_TakesRental() public {
        uint256 id = _reserved();
        vm.expectEmit(address(hub));
        emit GpuOptions.OfferRedeemed(id, buyer, operator, RENTAL);
        vm.prank(buyer);
        hub.redeem(id);
        assertEq(usdc.balanceOf(address(hub)), TOTAL);
        _assertState(id, GpuOptions.OfferState.Redeemed, GpuOptions.Outcome.None);
    }

    function test_Redeem_RevertsWhenNotReservedOrAlreadyRedeemed() public {
        uint256 id = _open();
        _expectInvalidState(id, GpuOptions.OfferState.Open);
        vm.prank(buyer);
        hub.redeem(id);
        vm.startPrank(buyer);
        hub.reserve(id);
        hub.redeem(id);
        _expectInvalidState(id, GpuOptions.OfferState.Redeemed);
        hub.redeem(id);
        vm.stopPrank();
    }

    function test_Redeem_LastSecondBeforeStart() public {
        uint256 id = _reserved();
        vm.warp(start - 1);
        vm.prank(buyer);
        hub.redeem(id);
    }

    // ---------------------------------------------------------------- never redeemed

    function test_NotRedeemed_OperatorGetsFeeAndDeposit() public {
        uint256 id = _reserved();

        vm.warp(start - 1);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.WindowNotStarted.selector, uint256(start)));
        hub.settleNotRedeemed(id);

        vm.warp(start);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.WindowAlreadyStarted.selector, uint256(start)));
        hub.redeem(id);

        GpuOptions.Payout memory p;
        p.operatorFee = FEE;
        p.operatorDeposit = DEPOSIT;
        vm.expectEmit(address(hub));
        emit GpuOptions.OfferSettled(id, operator, buyer, GpuOptions.Outcome.NotRedeemed, p);
        vm.prank(stranger); // anyone can trigger it
        hub.settleNotRedeemed(id);

        assertEq(usdc.balanceOf(operator), FUNDS + FEE);
        assertEq(usdc.balanceOf(buyer), FUNDS - FEE);
        assertEq(usdc.balanceOf(address(hub)), 0);
        _assertState(id, GpuOptions.OfferState.Settled, GpuOptions.Outcome.NotRedeemed);
        _assertTerminal(id, GpuOptions.OfferState.Settled);
    }

    function test_NotRedeemed_RevertsWhenOpenOrRedeemed() public {
        uint256 openId = _open();
        uint256 redeemedId = _redeemed();
        vm.warp(start);
        _expectInvalidState(openId, GpuOptions.OfferState.Open);
        hub.settleNotRedeemed(openId);
        _expectInvalidState(redeemedId, GpuOptions.OfferState.Redeemed);
        hub.settleNotRedeemed(redeemedId);
    }

    // ---------------------------------------------------------------- delivery

    function test_ConfirmDelivery_OnlyReporter() public {
        uint256 id = _redeemed();
        vm.warp(start);
        address[4] memory callers = [operator, buyer, admin, stranger];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(GpuOptions.NotReporter.selector, callers[i]));
            hub.confirmDelivery(id);
        }
    }

    function test_ConfirmDelivery_NotBeforeStart() public {
        uint256 id = _redeemed();
        vm.warp(start - 1);
        vm.prank(reporter);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.WindowNotStarted.selector, uint256(start)));
        hub.confirmDelivery(id);
    }

    function test_ConfirmDelivery_AtExactlyTenMinutes() public {
        uint256 id = _redeemed();
        vm.warp(start + 10 minutes);
        vm.expectRevert(
            abi.encodeWithSelector(GpuOptions.DeliveryDeadlineNotPassed.selector, uint256(start) + 10 minutes)
        );
        hub.settleNotDelivered(id);

        vm.expectEmit(address(hub));
        emit GpuOptions.DeliveryConfirmed(id, buyer, operator, block.timestamp);
        vm.prank(reporter);
        hub.confirmDelivery(id);
        _assertState(id, GpuOptions.OfferState.Active, GpuOptions.Outcome.None);

        // Once delivery is confirmed, the no-delivery refund is closed.
        vm.warp(start + 10 minutes + 1);
        _expectInvalidState(id, GpuOptions.OfferState.Active);
        hub.settleNotDelivered(id);
    }

    function test_ConfirmDelivery_ShortWindowMustNotHaveEnded() public {
        vm.prank(operator);
        uint256 id = hub.createOffer(GPU, RENTAL, FEE, start, start + 5 minutes);
        vm.startPrank(buyer);
        hub.reserve(id);
        hub.redeem(id);
        vm.stopPrank();

        vm.warp(start + 5 minutes);
        vm.prank(reporter);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.WindowAlreadyEnded.selector, uint256(start) + 5 minutes));
        hub.confirmDelivery(id);

        vm.warp(start + 10 minutes + 1);
        hub.settleNotDelivered(id);
        _assertReceived(0, TOTAL);
    }

    function test_NotDelivered_BuyerGetsEverything() public {
        uint256 id = _redeemed();
        vm.warp(start + 10 minutes + 1);
        vm.prank(reporter);
        vm.expectRevert(
            abi.encodeWithSelector(GpuOptions.DeliveryDeadlinePassed.selector, uint256(start) + 10 minutes)
        );
        hub.confirmDelivery(id);

        GpuOptions.Payout memory p;
        p.buyerFee = FEE;
        p.buyerRental = RENTAL;
        p.buyerDeposit = DEPOSIT;
        vm.expectEmit(address(hub));
        emit GpuOptions.OfferSettled(id, operator, buyer, GpuOptions.Outcome.NotDelivered, p);
        vm.prank(stranger);
        hub.settleNotDelivered(id);

        _assertReceived(0, TOTAL);
        _assertState(id, GpuOptions.OfferState.Settled, GpuOptions.Outcome.NotDelivered);
        _assertTerminal(id, GpuOptions.OfferState.Settled);
    }

    // ---------------------------------------------------------------- mid-job failure

    function _failAt(uint64 elapsed, uint256 operatorRental, uint256 operatorDeposit) internal {
        uint256 id = _active();
        uint64 failedAt = start + elapsed;
        vm.warp(failedAt);

        GpuOptions.Payout memory p;
        p.operatorRental = operatorRental;
        p.operatorDeposit = operatorDeposit;
        p.buyerFee = FEE;
        p.buyerRental = RENTAL - operatorRental;
        p.buyerDeposit = DEPOSIT - operatorDeposit;
        assertEq(abi.encode(hub.previewFailure(id, failedAt)), abi.encode(p));

        vm.expectEmit(address(hub));
        emit GpuOptions.FailureReported(id, failedAt, elapsed, DURATION);
        vm.expectEmit(address(hub));
        emit GpuOptions.OfferSettled(id, operator, buyer, GpuOptions.Outcome.FailedMidJob, p);
        vm.prank(reporter);
        hub.reportFailure(id, failedAt);

        uint256 operatorTotal = operatorRental + operatorDeposit;
        _assertReceived(operatorTotal, TOTAL - operatorTotal);
        _assertState(id, GpuOptions.OfferState.Settled, GpuOptions.Outcome.FailedMidJob);
        _assertTerminal(id, GpuOptions.OfferState.Settled);
    }

    function test_Failure_0Percent() public {
        _failAt(0, 0, 0);
    }

    function test_Failure_25Percent() public {
        _failAt(1 hours, 25e6, 5e6);
    }

    function test_Failure_50Percent() public {
        _failAt(2 hours, 50e6, 10e6);
    }

    function test_Failure_OneThird_RoundsDownForOperator() public {
        // 4800 / 14400 seconds: 33.333333 of 100 USDC and 6.666666 of 20 USDC.
        _failAt(4_800, 33_333_333, 6_666_666);
    }

    function test_Failure_100Percent() public {
        _failAt(DURATION, RENTAL, DEPOSIT);
    }

    function test_Failure_OnlyReporter() public {
        uint256 id = _active();
        address[4] memory callers = [operator, buyer, admin, stranger];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(GpuOptions.NotReporter.selector, callers[i]));
            hub.reportFailure(id, start);
        }
    }

    function test_Failure_RejectsInvalidTimestamps() public {
        uint256 id = _active();
        vm.startPrank(reporter);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.InvalidFailureTimestamp.selector, start - 1));
        hub.reportFailure(id, start - 1);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.InvalidFailureTimestamp.selector, start + 1));
        hub.reportFailure(id, start + 1); // in the future
        vm.warp(end + 1);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.InvalidFailureTimestamp.selector, end + 1));
        hub.reportFailure(id, end + 1);
        vm.stopPrank();
    }

    function test_Failure_ReportPeriodBoundary() public {
        uint256 first = _active();
        vm.warp(start - 1);
        uint256 second = _active();
        uint256 deadline = uint256(end) + 1 hours;

        vm.warp(deadline);
        vm.prank(reporter);
        hub.reportFailure(first, end - 1);

        vm.warp(deadline + 1);
        vm.prank(reporter);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.ReportPeriodEnded.selector, deadline));
        hub.reportFailure(second, end - 1);
    }

    function test_Failure_RevertsBeforeDelivery() public {
        uint256 id = _redeemed();
        vm.warp(start);
        _expectInvalidState(id, GpuOptions.OfferState.Redeemed);
        vm.prank(reporter);
        hub.reportFailure(id, start);
    }

    function test_PreviewFailure_Reverts() public {
        _expectInvalidState(7, GpuOptions.OfferState.None);
        hub.previewFailure(7, start);
        uint256 id = _open();
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.InvalidFailureTimestamp.selector, end + 1));
        hub.previewFailure(id, end + 1);
    }

    function testFuzz_Failure_ConservesFunds(
        uint256 rental,
        uint256 fee,
        uint16 bps,
        uint64 duration,
        uint64 elapsed
    ) public {
        rental = bound(rental, 1, 1e30);
        fee = bound(fee, 1, 1e30);
        bps = uint16(bound(bps, 0, 10_000));
        duration = uint64(bound(duration, 1, 365 days));
        elapsed = uint64(bound(elapsed, 0, duration));

        uint256 deposit = rental * bps / 10_000;
        address op = makeAddr("fuzzOperator");
        address by = makeAddr("fuzzBuyer");
        usdc.mint(op, deposit);
        usdc.mint(by, fee + rental);

        vm.startPrank(admin);
        hub.setDepositBps(bps);
        hub.setOperatorApproval(op, true);
        vm.stopPrank();

        vm.startPrank(op);
        usdc.approve(address(hub), deposit);
        uint256 id = hub.createOffer(GPU, rental, fee, start, start + duration);
        vm.stopPrank();

        vm.startPrank(by);
        usdc.approve(address(hub), fee + rental);
        hub.reserve(id);
        hub.redeem(id);
        vm.stopPrank();
        assertEq(usdc.balanceOf(address(hub)), fee + rental + deposit);

        vm.warp(start);
        vm.prank(reporter);
        hub.confirmDelivery(id);
        vm.warp(start + elapsed);
        vm.prank(reporter);
        hub.reportFailure(id, start + elapsed);

        uint256 operatorExpected = rental * elapsed / duration + deposit * elapsed / duration;
        assertEq(usdc.balanceOf(op), operatorExpected, "operator share");
        assertEq(usdc.balanceOf(op) + usdc.balanceOf(by), fee + rental + deposit, "conservation");
        assertEq(usdc.balanceOf(address(hub)), 0, "dust");
    }

    // ---------------------------------------------------------------- success

    function test_Completed_ReporterSettlesAtEnd() public {
        uint256 id = _active();
        vm.warp(end);

        GpuOptions.Payout memory p;
        p.operatorFee = FEE;
        p.operatorRental = RENTAL;
        p.operatorDeposit = DEPOSIT;
        vm.expectEmit(address(hub));
        emit GpuOptions.OfferSettled(id, operator, buyer, GpuOptions.Outcome.Completed, p);
        vm.prank(reporter);
        hub.settleCompleted(id);

        _assertReceived(TOTAL, 0);
        _assertState(id, GpuOptions.OfferState.Settled, GpuOptions.Outcome.Completed);
        _assertTerminal(id, GpuOptions.OfferState.Settled);
    }

    function test_Completed_ReporterCanVerifyEarly() public {
        uint256 id = _active();
        vm.warp(start + 1 hours);
        vm.prank(reporter);
        hub.settleCompleted(id);
        _assertReceived(TOTAL, 0);
    }

    function test_Completed_AnyoneCanSettleAfterReportPeriod() public {
        uint256 id = _active();
        uint256 deadline = uint256(end) + 1 hours;
        vm.warp(deadline);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(GpuOptions.ReportPeriodNotEnded.selector, deadline));
        hub.settleCompleted(id);
        vm.warp(deadline + 1);
        vm.prank(stranger);
        hub.settleCompleted(id);
        _assertReceived(TOTAL, 0);
    }

    function test_Completed_RevertsWithoutDelivery() public {
        uint256 id = _redeemed();
        vm.warp(end);
        _expectInvalidState(id, GpuOptions.OfferState.Redeemed);
        vm.prank(reporter);
        hub.settleCompleted(id);
    }

    // ---------------------------------------------------------------- blocked recipients and reentrancy

    function test_BlockedBuyer_DoesNotBlockOperatorPayout() public {
        uint256 id = _active();
        vm.warp(start + 2 hours);
        usdc.setBlocked(buyer, true);

        uint256 buyerShare = 50e6 + 10e6 + FEE;
        vm.expectEmit(address(hub));
        emit GpuOptions.PayoutCredited(id, buyer, buyerShare);
        vm.prank(reporter);
        hub.reportFailure(id, start + 2 hours);
        assertEq(usdc.balanceOf(operator), FUNDS - DEPOSIT + 60e6);
        assertEq(hub.pendingWithdrawals(buyer), buyerShare);
        assertEq(usdc.balanceOf(address(hub)), buyerShare);

        // Still blocked: the withdrawal fails and the credit is kept.
        vm.prank(buyer);
        vm.expectRevert();
        hub.withdraw();
        assertEq(hub.pendingWithdrawals(buyer), buyerShare);

        usdc.setBlocked(buyer, false);
        vm.expectEmit(address(hub));
        emit GpuOptions.Withdrawn(buyer, buyerShare);
        vm.prank(buyer);
        hub.withdraw();
        _assertReceived(60e6, buyerShare);

        vm.prank(buyer);
        vm.expectRevert(GpuOptions.NothingToWithdraw.selector);
        hub.withdraw();
    }

    function test_Reentrancy_IsBlockedDuringPayout() public {
        ReentrantUSDC evil = new ReentrantUSDC();
        GpuOptions evilHub = new GpuOptions(evil, admin, reporter);
        vm.prank(admin);
        evilHub.setOperatorApproval(operator, true);
        evil.mint(operator, FUNDS);
        evil.mint(buyer, FUNDS);

        vm.startPrank(operator);
        evil.approve(address(evilHub), type(uint256).max);
        uint256 first = evilHub.createOffer(GPU, RENTAL, FEE, start, end);
        uint256 second = evilHub.createOffer(GPU, RENTAL, FEE, start, end);
        vm.stopPrank();
        vm.startPrank(buyer);
        evil.approve(address(evilHub), type(uint256).max);
        evilHub.reserve(first);
        evilHub.reserve(second);
        vm.stopPrank();

        // `second` could be settled by anyone at this point, so only the reentrancy guard can stop the inner call.
        vm.warp(start);
        evil.arm(address(evilHub), abi.encodeCall(GpuOptions.settleNotRedeemed, (second)));
        evilHub.settleNotRedeemed(first);
        assertTrue(evil.attempted());
        assertFalse(evil.succeeded());
        assertEq(uint8(evilHub.getOffer(second).state), uint8(GpuOptions.OfferState.Reserved));
        assertEq(evil.balanceOf(address(evilHub)), FEE + DEPOSIT);
    }

    // ---------------------------------------------------------------- isolation and views

    function test_ParallelOffersDoNotShareFunds() public {
        uint256 a = _redeemed();
        uint256 b = _reserved();
        uint256 c = _open();
        vm.warp(start + 10 minutes + 1);
        hub.settleNotDelivered(a);
        assertEq(usdc.balanceOf(address(hub)), FEE + 2 * DEPOSIT);
        hub.settleNotRedeemed(b);
        assertEq(usdc.balanceOf(address(hub)), DEPOSIT);
        vm.prank(operator);
        hub.cancelOffer(c);
        assertEq(usdc.balanceOf(address(hub)), 0);
    }

    function test_GetOffers_Pages() public {
        _open();
        _open();
        _reserved();
        assertEq(hub.getOffers(0, 10).length, 0);
        assertEq(hub.getOffers(4, 10).length, 0);
        assertEq(hub.getOffers(1, 2).length, 2);
        GpuOptions.Offer[] memory page = hub.getOffers(2, type(uint256).max);
        assertEq(page.length, 2);
        assertEq(page[0].buyer, address(0));
        assertEq(page[1].buyer, buyer);
    }
}
