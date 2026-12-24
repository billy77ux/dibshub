// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title DibsHub GPU reservation escrow
/// @notice One offer = one GPU, one time window, one buyer, one fixed price. Test networks only; not professionally
/// audited.
///
/// State machine:
///   None -> Open -> Reserved -> Redeemed -> Active -> Settled
///           Open -> Cancelled
///                   Reserved -> Settled             (never redeemed)
///                               Redeemed -> Settled (delivery not confirmed in time)
///
/// Payouts are pushed to the recipient at settlement. If the token refuses a transfer (for example, USDC has blocked
/// the recipient), that amount is credited to `pendingWithdrawals` so one party can never block the other's payout.
contract GpuOptions is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------
    // Types
    // ------------------------------------------------------------------

    enum OfferState {
        None, // offer does not exist
        Open,
        Reserved,
        Redeemed,
        Active, // delivery confirmed, job running
        Settled,
        Cancelled
    }

    enum Outcome {
        None, // not settled
        NotRedeemed,
        NotDelivered,
        FailedMidJob,
        Completed
    }

    struct Offer {
        address operator;
        uint64 startTime;
        uint16 depositBps; // rate in force when the offer was created
        OfferState state;
        Outcome outcome;
        address buyer;
        uint64 endTime;
        bytes32 gpuId;
        uint256 rentalPrice;
        uint256 reservationFee;
        uint256 deposit; // exact amount escrowed at creation
    }

    /// @dev Who receives each part of the escrow.
    struct Payout {
        uint256 operatorFee;
        uint256 operatorRental;
        uint256 operatorDeposit;
        uint256 buyerFee;
        uint256 buyerRental;
        uint256 buyerDeposit;
    }

    // ------------------------------------------------------------------
    // Constants and storage
    // ------------------------------------------------------------------

    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant DELIVERY_WINDOW = 10 minutes;

    /// @notice Time after `endTime` in which the reporter can still report a mid-job failure. Once it has passed,
    /// anyone can settle the offer as a success.
    uint256 public constant REPORT_GRACE = 1 hours;

    IERC20 public immutable token;

    /// @notice Service that confirms delivery, reports failures and verifies completion.
    address public reporter;

    /// @notice Deposit rate for new offers, in basis points of the rental price.
    uint16 public depositBps = 2_000;

    /// @notice Number of offers created. Offer ids run from 1 to `offerCount`.
    uint256 public offerCount;

    mapping(address operator => bool) public approvedOperators;

    /// @notice Payouts the token refused to deliver, claimable with `withdraw`.
    mapping(address account => uint256) public pendingWithdrawals;

    mapping(uint256 offerId => Offer) private _offers;

    // ------------------------------------------------------------------
    // Events
    // ------------------------------------------------------------------

    event OperatorApprovalUpdated(address indexed operator, bool approved);
    event ReporterUpdated(address indexed previousReporter, address indexed newReporter);
    event DepositBpsUpdated(uint16 previousBps, uint16 newBps);

    event OfferCreated(
        uint256 indexed offerId,
        address indexed operator,
        bytes32 indexed gpuId,
        uint256 rentalPrice,
        uint256 reservationFee,
        uint256 deposit,
        uint16 depositBps,
        uint64 startTime,
        uint64 endTime
    );
    event OfferCancelled(uint256 indexed offerId, address indexed operator, uint256 depositReturned);
    event OfferReserved(
        uint256 indexed offerId, address indexed buyer, address indexed operator, uint256 reservationFee
    );
    event OfferRedeemed(uint256 indexed offerId, address indexed buyer, address indexed operator, uint256 rentalPrice);
    event DeliveryConfirmed(
        uint256 indexed offerId, address indexed buyer, address indexed operator, uint256 confirmedAt
    );
    event FailureReported(uint256 indexed offerId, uint64 failureTimestamp, uint256 elapsed, uint256 duration);

    /// @notice Emitted exactly once for every settled offer, with the full payout breakdown.
    event OfferSettled(
        uint256 indexed offerId, address indexed operator, address indexed buyer, Outcome outcome, Payout payout
    );

    event PayoutSent(uint256 indexed offerId, address indexed recipient, uint256 amount);
    event PayoutCredited(uint256 indexed offerId, address indexed recipient, uint256 amount);
    event Withdrawn(address indexed account, uint256 amount);

    // ------------------------------------------------------------------
    // Errors
    // ------------------------------------------------------------------

    error ZeroAddress();
    error ZeroGpuId();
    error ZeroRentalPrice();
    error ZeroReservationFee();
    error InvalidWindow(uint64 startTime, uint64 endTime);
    error DepositBpsTooHigh(uint16 bps);
    error OperatorNotApproved(address caller);
    error NotOperator(address caller);
    error NotBuyer(address caller);
    error NotReporter(address caller);
    error InvalidState(uint256 offerId, OfferState current);
    error WindowAlreadyStarted(uint256 startTime);
    error WindowNotStarted(uint256 startTime);
    error DeliveryDeadlinePassed(uint256 deadline);
    error DeliveryDeadlineNotPassed(uint256 deadline);
    error WindowAlreadyEnded(uint256 endTime);
    error InvalidFailureTimestamp(uint64 failureTimestamp);
    error ReportPeriodEnded(uint256 deadline);
    error ReportPeriodNotEnded(uint256 deadline);
    error NothingToWithdraw();
    error RenounceDisabled();

    // ------------------------------------------------------------------
    // Construction and admin
    // ------------------------------------------------------------------

    constructor(IERC20 token_, address initialOwner, address initialReporter) Ownable(initialOwner) {
        if (address(token_) == address(0) || initialReporter == address(0)) revert ZeroAddress();
        token = token_;
        reporter = initialReporter;
        emit ReporterUpdated(address(0), initialReporter);
        emit DepositBpsUpdated(0, depositBps);
    }

    /// @notice Approve or revoke an operator. Revoking only blocks new offers; existing offers are unaffected.
    function setOperatorApproval(address operator, bool approved) external onlyOwner {
        if (operator == address(0)) revert ZeroAddress();
        approvedOperators[operator] = approved;
        emit OperatorApprovalUpdated(operator, approved);
    }

    function setReporter(address newReporter) external onlyOwner {
        if (newReporter == address(0)) revert ZeroAddress();
        emit ReporterUpdated(reporter, newReporter);
        reporter = newReporter;
    }

    /// @notice Change the deposit rate for new offers. Existing offers keep the deposit they were created with.
    function setDepositBps(uint16 newBps) external onlyOwner {
        if (newBps > BPS_DENOMINATOR) revert DepositBpsTooHigh(newBps);
        emit DepositBpsUpdated(depositBps, newBps);
        depositBps = newBps;
    }

    /// @dev Without an owner, a lost or compromised reporter could never be replaced.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    // ------------------------------------------------------------------
    // Operator
    // ------------------------------------------------------------------

    /// @notice List one GPU for one time window and escrow the operator deposit.
    /// @param gpuId Identifier of the GPU, for example the keccak256 hash of its UUID.
    /// @param rentalPrice Full price for the whole window, in token units (USDC has 6 decimals).
    function createOffer(
        bytes32 gpuId,
        uint256 rentalPrice,
        uint256 reservationFee,
        uint64 startTime,
        uint64 endTime
    ) external nonReentrant returns (uint256 offerId) {
        if (!approvedOperators[msg.sender]) revert OperatorNotApproved(msg.sender);
        if (gpuId == bytes32(0)) revert ZeroGpuId();
        if (rentalPrice == 0) revert ZeroRentalPrice();
        if (reservationFee == 0) revert ZeroReservationFee();
        if (startTime <= block.timestamp || endTime <= startTime) revert InvalidWindow(startTime, endTime);

        uint16 bps = depositBps;
        uint256 deposit = requiredDeposit(rentalPrice);
        offerId = ++offerCount;

        Offer storage offer = _offers[offerId];
        offer.operator = msg.sender;
        offer.startTime = startTime;
        offer.endTime = endTime;
        offer.depositBps = bps;
        offer.state = OfferState.Open;
        offer.gpuId = gpuId;
        offer.rentalPrice = rentalPrice;
        offer.reservationFee = reservationFee;
        offer.deposit = deposit;

        emit OfferCreated(
            offerId, msg.sender, gpuId, rentalPrice, reservationFee, deposit, bps, startTime, endTime
        );
        token.safeTransferFrom(msg.sender, address(this), deposit);
    }

    /// @notice Cancel an offer nobody has reserved, before or after its start time, and reclaim the deposit.
    function cancelOffer(uint256 offerId) external nonReentrant {
        Offer storage offer = _offerInState(offerId, OfferState.Open);
        if (msg.sender != offer.operator) revert NotOperator(msg.sender);

        offer.state = OfferState.Cancelled;
        uint256 deposit = offer.deposit;
        emit OfferCancelled(offerId, msg.sender, deposit);
        _pay(offerId, msg.sender, deposit);
    }

    // ------------------------------------------------------------------
    // Buyer
    // ------------------------------------------------------------------

    /// @notice Reserve an open offer before it starts by paying the reservation fee.
    function reserve(uint256 offerId) external nonReentrant {
        Offer storage offer = _offerInState(offerId, OfferState.Open);
        if (block.timestamp >= offer.startTime) revert WindowAlreadyStarted(offer.startTime);

        offer.state = OfferState.Reserved;
        offer.buyer = msg.sender;
        uint256 fee = offer.reservationFee;
        emit OfferReserved(offerId, msg.sender, offer.operator, fee);
        token.safeTransferFrom(msg.sender, address(this), fee);
    }

    /// @notice Pay the full rental price. Only the reserving buyer can do this, strictly before the start time.
    function redeem(uint256 offerId) external nonReentrant {
        Offer storage offer = _offerInState(offerId, OfferState.Reserved);
        if (msg.sender != offer.buyer) revert NotBuyer(msg.sender);
        if (block.timestamp >= offer.startTime) revert WindowAlreadyStarted(offer.startTime);

        offer.state = OfferState.Redeemed;
        uint256 rentalPrice = offer.rentalPrice;
        emit OfferRedeemed(offerId, msg.sender, offer.operator, rentalPrice);
        token.safeTransferFrom(msg.sender, address(this), rentalPrice);
    }

    // ------------------------------------------------------------------
    // Reporter
    // ------------------------------------------------------------------

    /// @notice Confirm that the buyer has access to the GPU, from the start time to 10 minutes after it (inclusive).
    /// @dev Windows shorter than 10 minutes must also be confirmed before they end.
    function confirmDelivery(uint256 offerId) external {
        if (msg.sender != reporter) revert NotReporter(msg.sender);
        Offer storage offer = _offerInState(offerId, OfferState.Redeemed);
        uint256 startTime = offer.startTime;
        if (block.timestamp < startTime) revert WindowNotStarted(startTime);
        if (block.timestamp > startTime + DELIVERY_WINDOW) revert DeliveryDeadlinePassed(startTime + DELIVERY_WINDOW);
        if (block.timestamp >= offer.endTime) revert WindowAlreadyEnded(offer.endTime);

        offer.state = OfferState.Active;
        emit DeliveryConfirmed(offerId, offer.buyer, offer.operator, block.timestamp);
    }

    /// @notice Settle a job that failed after delivery, splitting the rental and the deposit by time used.
    /// @param failureTimestamp When the job failed. Must be within [startTime, endTime] and not in the future.
    function reportFailure(uint256 offerId, uint64 failureTimestamp) external nonReentrant {
        if (msg.sender != reporter) revert NotReporter(msg.sender);
        Offer storage offer = _offerInState(offerId, OfferState.Active);
        uint64 startTime = offer.startTime;
        uint64 endTime = offer.endTime;
        if (failureTimestamp < startTime || failureTimestamp > endTime || failureTimestamp > block.timestamp) {
            revert InvalidFailureTimestamp(failureTimestamp);
        }
        uint256 deadline = endTime + REPORT_GRACE;
        if (block.timestamp > deadline) revert ReportPeriodEnded(deadline);

        emit FailureReported(offerId, failureTimestamp, failureTimestamp - startTime, endTime - startTime);
        _settle(offerId, offer, Outcome.FailedMidJob, _failurePayout(offer, failureTimestamp));
    }

    // ------------------------------------------------------------------
    // Settlement
    // ------------------------------------------------------------------

    /// @notice Settle a reservation that was never redeemed. Anyone can call this from the start time.
    function settleNotRedeemed(uint256 offerId) external nonReentrant {
        Offer storage offer = _offerInState(offerId, OfferState.Reserved);
        if (block.timestamp < offer.startTime) revert WindowNotStarted(offer.startTime);

        Payout memory payout;
        payout.operatorFee = offer.reservationFee;
        payout.operatorDeposit = offer.deposit;
        _settle(offerId, offer, Outcome.NotRedeemed, payout);
    }

    /// @notice Refund the buyer in full, plus the deposit, when delivery was not confirmed within 10 minutes of the
    /// start time. Anyone can call this.
    function settleNotDelivered(uint256 offerId) external nonReentrant {
        Offer storage offer = _offerInState(offerId, OfferState.Redeemed);
        uint256 deadline = offer.startTime + DELIVERY_WINDOW;
        if (block.timestamp <= deadline) revert DeliveryDeadlineNotPassed(deadline);

        Payout memory payout;
        payout.buyerFee = offer.reservationFee;
        payout.buyerRental = offer.rentalPrice;
        payout.buyerDeposit = offer.deposit;
        _settle(offerId, offer, Outcome.NotDelivered, payout);
    }

    /// @notice Settle a successful job. The reporter can call this as soon as it has verified completion. Anyone else
    /// can call it once the failure-reporting period is over, so an offline reporter cannot trap funds.
    function settleCompleted(uint256 offerId) external nonReentrant {
        Offer storage offer = _offerInState(offerId, OfferState.Active);
        if (msg.sender != reporter) {
            uint256 deadline = offer.endTime + REPORT_GRACE;
            if (block.timestamp <= deadline) revert ReportPeriodNotEnded(deadline);
        }

        Payout memory payout;
        payout.operatorFee = offer.reservationFee;
        payout.operatorRental = offer.rentalPrice;
        payout.operatorDeposit = offer.deposit;
        _settle(offerId, offer, Outcome.Completed, payout);
    }

    /// @notice Claim payouts that could not be delivered at settlement.
    function withdraw() external nonReentrant {
        uint256 amount = pendingWithdrawals[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        pendingWithdrawals[msg.sender] = 0;
        emit Withdrawn(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice Full record of an offer. `state` is `None` if the offer does not exist.
    function getOffer(uint256 offerId) external view returns (Offer memory) {
        return _offers[offerId];
    }

    /// @notice Up to `limit` offers, starting at id `fromId`, for backfilling an index.
    function getOffers(uint256 fromId, uint256 limit) external view returns (Offer[] memory page) {
        uint256 count = offerCount;
        if (fromId == 0 || fromId > count) return page;
        page = new Offer[](Math.min(limit, count - fromId + 1));
        for (uint256 i = 0; i < page.length; ++i) {
            page[i] = _offers[fromId + i];
        }
    }

    /// @notice Whether the offer can be reserved right now.
    function isReservable(uint256 offerId) external view returns (bool) {
        Offer storage offer = _offers[offerId];
        return offer.state == OfferState.Open && block.timestamp < offer.startTime;
    }

    /// @notice Deposit a new offer at this price would need at the current rate, rounded down.
    function requiredDeposit(uint256 rentalPrice) public view returns (uint256) {
        return Math.mulDiv(rentalPrice, depositBps, BPS_DENOMINATOR);
    }

    /// @notice Payout split if the job failed at `failureTimestamp`.
    function previewFailure(uint256 offerId, uint64 failureTimestamp) external view returns (Payout memory) {
        Offer storage offer = _offers[offerId];
        if (offer.state == OfferState.None) revert InvalidState(offerId, OfferState.None);
        if (failureTimestamp < offer.startTime || failureTimestamp > offer.endTime) {
            revert InvalidFailureTimestamp(failureTimestamp);
        }
        return _failurePayout(offer, failureTimestamp);
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _offerInState(uint256 offerId, OfferState expected) private view returns (Offer storage offer) {
        offer = _offers[offerId];
        if (offer.state != expected) revert InvalidState(offerId, offer.state);
    }

    /// @dev The buyer's shares are remainders, so the parts always add up to the escrowed total.
    function _failurePayout(Offer storage offer, uint64 failureTimestamp)
        private
        view
        returns (Payout memory payout)
    {
        uint256 elapsed = failureTimestamp - offer.startTime;
        uint256 duration = offer.endTime - offer.startTime;
        payout.operatorRental = Math.mulDiv(offer.rentalPrice, elapsed, duration);
        payout.operatorDeposit = Math.mulDiv(offer.deposit, elapsed, duration);
        payout.buyerRental = offer.rentalPrice - payout.operatorRental;
        payout.buyerDeposit = offer.deposit - payout.operatorDeposit;
        payout.buyerFee = offer.reservationFee;
    }

    function _settle(uint256 offerId, Offer storage offer, Outcome outcome, Payout memory payout) private {
        address operator = offer.operator;
        address buyer = offer.buyer;
        offer.state = OfferState.Settled;
        offer.outcome = outcome;
        emit OfferSettled(offerId, operator, buyer, outcome, payout);

        _pay(offerId, operator, payout.operatorFee + payout.operatorRental + payout.operatorDeposit);
        _pay(offerId, buyer, payout.buyerFee + payout.buyerRental + payout.buyerDeposit);
    }

    /// @dev Only called after the offer has reached a terminal state, from `nonReentrant` functions.
    function _pay(uint256 offerId, address recipient, uint256 amount) private {
        if (amount == 0) return;
        if (token.trySafeTransfer(recipient, amount)) {
            emit PayoutSent(offerId, recipient, amount);
        } else {
            pendingWithdrawals[recipient] += amount;
            emit PayoutCredited(offerId, recipient, amount);
        }
    }
}
