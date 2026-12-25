import { ApiError, type Api, type HubConfig, type Offer, type Report } from "../api.ts";

/** A marketplace in memory, with the contract's rules for reports. For the demo and the tests. */
export class FakeApi implements Api {
  readonly hub: HubConfig = { chainId: 84532, hub: "0xf96bf61D588C819334bf577372FB977793552BBc", deliveryWindowSeconds: 600, reportGraceSeconds: 3600 };
  readonly all = new Map<string, Offer>();
  /** Every report that reached the chain, in order. */
  readonly sent: { id: string; action: string; failedAt?: number }[] = [];
  /** Makes every call fail, as when the API is down. */
  down = false;
  /** Keeps reports waiting instead of putting them on chain. */
  stuck = false;
  readonly #now: () => number;

  constructor(now: () => number = () => Math.floor(Date.now() / 1000)) {
    this.#now = now;
  }

  #offer(id: string) {
    if (this.down) throw new ApiError(0, "unreachable", "The API could not be reached: TEST");
    const offer = this.all.get(id);
    if (!offer) throw new ApiError(404, "offer_not_found", "This offer does not exist.");
    return offer;
  }

  config = async () => this.hub;
  offer = async (id: string) => ({ ...this.#offer(id) });
  reports = async () => [];
  clockSkew = () => 0;

  async offers(_operator: string, after: string) {
    if (this.down) throw new ApiError(0, "unreachable", "The API could not be reached: TEST");
    const rows = [...this.all.values()].filter((o) => BigInt(o.offerId) > BigInt(after)).slice(0, 2);
    return { offers: rows.map((o) => ({ ...o })), next: rows.length === 2 ? rows[1]!.offerId : null };
  }

  async report(id: string, kind: "delivery" | "completion" | "failure", failedAt?: number): Promise<Report> {
    const offer = this.#offer(id);
    const now = this.#now();
    const refuse = (code: string) => {
      throw new ApiError(409, code, code);
    };
    if (offer.state !== (kind === "delivery" ? "Redeemed" : "Active")) refuse("invalid_state");
    if (kind === "delivery" && now < offer.startTime) refuse("window_not_started");
    if (kind === "delivery" && (now > offer.startTime + 600 || now >= offer.endTime)) refuse("delivery_deadline_passed");
    if (kind === "failure") {
      if (failedAt! < offer.startTime || failedAt! > offer.endTime || failedAt! > now) refuse("invalid_failure_time");
      if (now > offer.endTime + 3600) refuse("report_period_ended");
    }
    const report = { action: kind, txHash: null, error: null };
    if (this.stuck) return { ...report, status: "queued" };
    this.sent.push({ id, action: kind, ...(failedAt !== undefined && { failedAt }) });
    offer.state = kind === "delivery" ? "Active" : "Settled";
    if (kind !== "delivery") offer.outcome = kind === "failure" ? "FailedMidJob" : "Completed";
    return { ...report, status: "confirmed" };
  }
}
