import { parseAbi } from "viem";

/** The parts of GpuOptions.sol the app uses. A call that is missing here is refused before the wallet opens. */
export const hubAbi = parseAbi([
  "function createOffer(bytes32 gpuId, uint256 rentalPrice, uint256 reservationFee, uint64 startTime, uint64 endTime) returns (uint256)",
  "function cancelOffer(uint256 offerId)",
  "function reserve(uint256 offerId)",
  "function redeem(uint256 offerId)",
  "function settleNotRedeemed(uint256 offerId)",
  "function settleNotDelivered(uint256 offerId)",
  "function settleCompleted(uint256 offerId)",
  "function withdraw()",
  "function setOperatorApproval(address operator, bool approved)",
  "function setDepositBps(uint16 newBps)",
  "function setReporter(address newReporter)",
  "error DeliveryDeadlineNotPassed(uint256 deadline)",
  "error DepositBpsTooHigh(uint16 bps)",
  "error InvalidState(uint256 offerId, uint8 current)",
  "error InvalidWindow(uint64 startTime, uint64 endTime)",
  "error NotBuyer(address caller)",
  "error NotOperator(address caller)",
  "error NothingToWithdraw()",
  "error OperatorNotApproved(address caller)",
  "error OwnableUnauthorizedAccount(address account)",
  "error ReportPeriodNotEnded(uint256 deadline)",
  "error WindowAlreadyStarted(uint256 startTime)",
  "error WindowNotStarted(uint256 startTime)",
]);

export const usdcAbi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function mint(address to, uint256 amount)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
]);
