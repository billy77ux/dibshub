# Bug & Gap Report: draft `GpuOptions.sol`

Line numbers refer to the original draft. "Fix" describes the new `src/GpuOptions.sol`. This is a code review against
the DibsHub business rules, not a professional security audit.

**No Critical issues:** nothing in the draft lets an outsider steal escrowed funds.

## High

1. **Offers do not identify a GPU (lines 16-25, 60). Breaks rule 2.** Nothing on chain says which GPU was reserved.
   *Fix:* a required `bytes32 gpuId`, stored and indexed in `OfferCreated`.
2. **Revoking an operator breaks existing offers (line 87). Breaks rule 1.** `reserve` requires the operator to still be
   verified, so revoking blocks reservations on offers that already exist.
   *Fix:* approval is checked only in `createOffer`.
3. **Reservations can be free (line 60). Undermines rule 4.** With `fee = 0`, anyone can lock up a GPU until its start
   time at no cost.
   *Fix:* the reservation fee must be greater than zero.
4. **Events are too thin to index (lines 39-40).** They leave out the buyer, prices, deposit, window, failure time and
   payout amounts. Admin changes and withdrawals emit nothing.
   *Fix:* one detailed event per transition, `OfferSettled` with the full payout breakdown, and events for every admin
   change and token payout.

## Medium

5. **Success cannot be settled at `endTime` (line 154). Breaks rule 8.** Everyone, including the reporter, must wait
   until more than 1 hour after the end.
   *Fix:* the reporter can settle once it has verified completion. Anyone else can settle after the 1-hour reporting
   period, so an operator cannot collect before a late failure is reported.
6. **A failure at exactly `endTime` is rejected (line 136, `<` should be `<=`). Breaks rule 7.** A 100% elapsed split is
   impossible.
   *Fix:* the end time is included.
7. **The price is calculated, not fixed (line 65). Breaks rule 2.** `pricePerHour * seconds / 1 hours` rounds down, so
   the total can differ from the price the operator meant.
   *Fix:* the operator passes the exact `rentalPrice`.
8. **Settlement does not pay anyone (lines 78, 108, 127, 146-147, 155). Differs from rules 5-8.** It only credits an
   internal balance, and each party must send a second transaction.
   *Fix:* settlement transfers directly. If the token refuses a transfer (USDC can block accounts), the amount is
   credited for `withdraw`, so one blocked party cannot trap the other's money.
9. **Windows shorter than 10 minutes can be confirmed after they end (lines 115-118).** The operator could then be paid
   in full for a job that never ran.
   *Fix:* delivery must also be confirmed before `endTime`.
10. **The reporter can be lost (lines 42-45, 51).** It can be set to the zero address, and the change emits no event. No
    delivery can then be confirmed, so operators lose their deposits.
    *Fix:* zero address rejected and changes emit an event.
11. **Ownership can be lost in one step (line 11).** A mistyped address, or `renounceOwnership`, permanently removes
    admin control.
    *Fix:* `Ownable2Step`, with renouncing disabled.
12. **`Failed` means two different things (lines 128, 148).** No delivery and mid-job failure have different payouts but
    the same status.
    *Fix:* a single `Settled` state plus an `Outcome`.

## Low

13. **Deposit rounding differs from rule 7 (lines 144-146).** The draft rounds the buyer's share down, so the operator
    can get 1 unit (0.000001 USDC) too much. No dust is lost.
    *Fix:* the operator's share rounds down and the buyer gets the remainder.
14. **Offers that do not exist look `Open` (line 14).** `Open` is enum value 0. Other checks happen to catch it.
    *Fix:* `None` is value 0.
15. **The constructor accepts a zero token address (lines 42-45).** *Fix:* rejected.
16. **Not enough views for Step 2.** There is no paged read, payout preview or stored deposit rate.
    *Fix:* `getOffer`, `getOffers`, `isReservable`, `requiredDeposit`, `previewFailure`, and `depositBps` on each offer.
17. **Very large amounts can overflow the split (lines 143-144).** Not reachable with real USDC, but possible with an
    unlimited mock token.
    *Fix:* OpenZeppelin `Math.mulDiv`.
18. **String errors, and an event emitted after an external call (lines 71-72).**
    *Fix:* custom errors, with events emitted before token transfers.

## Checked and already correct in the draft

- **Deposit changes:** each offer stores its own deposit, so changing the rate does not affect existing offers.
- **ERC-20 returns:** every transfer uses `SafeERC20`.
- **Reentrancy:** state changes come before token transfers. No exploitable path found.
- **Dust:** the failure split adds up exactly.
- **Boundaries:** `startTime` and `startTime + 10 minutes` are handled correctly for reserve, redeem, expiry, delivery
  confirmation and no-delivery claims.
- **Reservations:** a second buyer cannot take over or redeem someone else's reservation.

## Who can do what

| Action | Caller | When |
|---|---|---|
| Approve or revoke operators, set deposit rate, set reporter | Admin | Any time |
| `createOffer` | Approved operator | Before `startTime` |
| `cancelOffer` | That offer's operator | Any time while unreserved |
| `reserve` | Anyone | Before `startTime` |
| `redeem` | The buyer who reserved | Before `startTime` |
| `settleNotRedeemed` | Anyone | From `startTime` |
| `confirmDelivery` | Reporter | `startTime` to `startTime + 10 min`, inclusive |
| `settleNotDelivered` | Anyone | After `startTime + 10 min` |
| `reportFailure` | Reporter | Until `endTime + 1 hour`, inclusive |
| `settleCompleted` | Reporter | Once completion is verified |
| `settleCompleted` | Anyone | After `endTime + 1 hour` |

## Remaining risks

- **The reporter is trusted.** It decides whether delivery happened, when a job failed and whether it completed. There
  is no on-chain dispute process. If it is offline during the 10-minute delivery window, the buyer gets the operator's
  deposit even if the GPU was delivered.
- **Double-booking is not blocked on chain.** An operator can list the same `gpuId` for overlapping windows. Step 2
  should reject this before showing the offers.
