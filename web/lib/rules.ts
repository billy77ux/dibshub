import type { HubConfig, Offer } from "./api.ts";
import { duration, usdc, whenFull } from "./format.ts";

type Windows = Pick<HubConfig, "deliveryWindowSeconds" | "reportGraceSeconds">;

/** The timeout settlement anyone may send, and the first second the contract accepts it. Mirrors the API. */
export function settlement(o: Offer, w: Windows): { call: string; from: number } | null {
  if (o.state === "Reserved") return { call: "settleNotRedeemed", from: o.startTime };
  if (o.state === "Redeemed") return { call: "settleNotDelivered", from: o.startTime + w.deliveryWindowSeconds + 1 };
  if (o.state === "Active") return { call: "settleCompleted", from: o.endTime + w.reportGraceSeconds + 1 };
  return null;
}

export interface Status { label: string; tone: "good" | "wait" | "bad" | "done"; detail: string }

export function status(o: Offer, w: Windows, now: number): Status {
  switch (o.state) {
    case "Open":
      if (now >= o.startTime) return { label: "Not reserved", tone: "done", detail: "The start passed with no buyer. The operator can cancel to get the deposit back." };
      if (o.reservable) return { label: "Available", tone: "good", detail: `Reserve before ${whenFull(o.startTime)}.` };
      return {
        label: "Unavailable", tone: "bad",
        detail: o.gpu.doubleBooked ? "This GPU has another offer at the same time." : o.gpu.registered ? "The marketplace is catching up with the chain." : "This GPU is not registered in the marketplace.",
      };
    case "Reserved":
      return now < o.startTime
        ? { label: "Reserved", tone: "wait", detail: `The buyer must pay the rental before ${whenFull(o.startTime)}, or loses the reservation fee.` }
        : { label: "Not paid in time", tone: "bad", detail: "The rental was not paid before the start. The operator keeps the fee and gets the deposit back." };
    case "Redeemed":
      if (now < o.startTime) return { label: "Paid", tone: "good", detail: `Access opens at ${whenFull(o.startTime)}.` };
      return now <= o.startTime + w.deliveryWindowSeconds
        ? { label: "Starting", tone: "wait", detail: `Waiting for confirmed delivery, due by ${whenFull(o.startTime + w.deliveryWindowSeconds)}.` }
        : { label: "Not delivered", tone: "bad", detail: "Delivery was not confirmed in time. The buyer gets everything back, plus the operator's deposit." };
    case "Active":
      return now < o.endTime
        ? { label: "Running", tone: "good", detail: `Ends at ${whenFull(o.endTime)}, in ${duration(o.endTime - now)}.` }
        : { label: "Finishing", tone: "wait", detail: "The rental has ended and is waiting for its result." };
    case "Settled":
      return {
        NotRedeemed: { label: "Not paid in time", tone: "done", detail: "The buyer did not pay the rental, so the operator kept the fee." },
        NotDelivered: { label: "Refunded", tone: "bad", detail: "The GPU was not delivered. The buyer got everything back, plus the deposit." },
        FailedMidJob: { label: "Partly refunded", tone: "bad", detail: "The GPU failed during the rental. The rental and deposit were split by time used." },
        Completed: { label: "Completed", tone: "done", detail: "The rental ran to the end and the operator was paid." },
        None: { label: "Settled", tone: "done", detail: "" },
      }[o.outcome] as Status;
    case "Cancelled":
      return { label: "Cancelled", tone: "done", detail: "The operator cancelled this offer before anyone reserved it." };
  }
}

export function payoutTotals(o: Offer): { buyer: string; operator: string } | null {
  const p = o.payout;
  if (!p) return null;
  const sum = (...v: string[]) => usdc(v.reduce((a, b) => a + BigInt(b), 0n));
  return { buyer: sum(p.buyerFee, p.buyerRental, p.buyerDeposit), operator: sum(p.operatorFee, p.operatorRental, p.operatorDeposit) };
}

export const gpuName = (o: Offer) => o.gpu.model ?? "Unregistered GPU";
