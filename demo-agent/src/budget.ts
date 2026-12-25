import type { ChainOffer } from "./wallet.ts";

/** The most an offer can cost: the reservation fee and the rental. */
export const totalOf = (o: Pick<ChainOffer, "reservationFee" | "rentalPrice">) => o.reservationFee + o.rentalPrice;

/**
 * How much of the budget an offer uses up. The contract is the source, so losing the agent's files does not reset the
 * budget. Refunds are not added back, just like the API's own cap.
 */
export function used(o: ChainOffer, wallet: string, now: number, intended: boolean): { paid: bigint; held: bigint } {
  const total = totalOf(o);
  if (o.buyer !== wallet) {
    // A reservation that was started but is not on chain (yet) can still go through until the offer starts.
    return { paid: 0n, held: intended && o.state === "Open" && now < o.startTime ? total : 0n };
  }
  if (o.state === "Reserved") return { paid: o.reservationFee, held: now < o.startTime ? o.rentalPrice : 0n };
  if (o.state === "Settled" && o.outcome === "NotRedeemed") return { paid: o.reservationFee, held: 0n };
  return { paid: total, held: 0n };
}

export interface Limits {
  budget: bigint;
  maxRental: bigint;
  /** Paid and held together. */
  used: bigint;
  /** What the API key may still spend. */
  keyLeft: bigint;
  /** USDC in the wallet. */
  balance: bigint;
}

/** The most the next rental could cost, whatever its own limit is. */
export const available = (l: Limits) => {
  const least = [l.budget - l.used, l.keyLeft, l.balance].reduce((a, b) => (b < a ? b : a));
  return least > 0n ? least : 0n;
};

export interface Wish { model: string; minSeconds: number; startWithinSeconds: number }

/** Enough time before the start to reserve and pay, with room for a slow network. */
export const LEAD_SECONDS = 120;

/** Why the agent will not take this offer, or undefined when it may. Used for both the plan and the purchase. */
export function reasonAgainst(o: ChainOffer, model: string | null, wallet: string, now: number, limits: Limits, wish: Wish): string | undefined {
  const total = totalOf(o);
  if (o.state !== "Open") return `it is ${o.state}`;
  if (o.operator === wallet) return "it is this wallet's own offer";
  if (wish.model && model?.toLowerCase() !== wish.model.toLowerCase()) return `the GPU is ${model ?? "unknown"}, not ${wish.model}`;
  if (o.startTime < now + LEAD_SECONDS) return "it starts too soon";
  if (o.startTime > now + wish.startWithinSeconds) return "it starts too late";
  if (o.endTime - o.startTime < wish.minSeconds) return "it is too short";
  if (total > limits.maxRental) return "it costs more than MAX_RENTAL_USDC";
  if (total > limits.budget - limits.used) return "it costs more than what is left of BUDGET_USDC";
  if (total > limits.keyLeft) return "it costs more than the API key may still spend";
  if (total > limits.balance) return "the wallet does not hold enough USDC";
  return undefined;
}

/** Cheapest per second first, then the earliest start. Compared without rounding. */
export function byPrice(a: ChainOffer, b: ChainOffer): number {
  const difference = totalOf(a) * BigInt(b.endTime - b.startTime) - totalOf(b) * BigInt(a.endTime - a.startTime);
  return difference < 0n ? -1 : difference > 0n ? 1 : a.startTime - b.startTime;
}
