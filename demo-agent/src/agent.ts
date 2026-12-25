import { ApiError, type Api } from "./api.ts";
import { available, byPrice, reasonAgainst, totalOf, used, type Limits } from "./budget.ts";
import type { Config } from "./config.ts";
import type { Gpu } from "./job.ts";
import { usdc } from "./money.ts";
import type { Rental, Store } from "./store.ts";
import { RefusedError, type ChainOffer, type Wallet } from "./wallet.ts";

const DELIVERY_WINDOW = 600;
const REPORT_GRACE = 3600;
const time = (seconds: number) => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export interface AgentOptions {
  config: Config;
  api: Pick<Api, "prepare" | "reservable" | "refund" | "account">;
  wallet: Pick<Wallet, "address" | "now" | "usdc" | "offer" | "allOffers" | "execute">;
  gpu: Gpu;
  store: Store;
  log: (message: string) => void;
}
export interface Choice { offer: ChainOffer; model: string | null; against: string | undefined }

/**
 * Rents GPUs within fixed limits. Every `tick` reads the contract and does the next thing that is due, so a restart
 * simply carries on.
 *
 *   choose -> reserve (fee) -> redeem (rental) -> wait for access -> run the job -> wait for settlement -> receipt
 */
export class Agent {
  readonly #o: AgentOptions;
  #rentals: number;
  #said = new Map<string, string>();

  constructor(options: AgentOptions) {
    this.#o = options;
    this.#rentals = options.store.unfinished.length;
  }

  /** True when this run has made all its rentals and each of them is over. */
  get done() {
    return this.#rentals >= this.#o.config.MAX_RENTALS && this.#o.store.unfinished.length === 0;
  }

  async tick(): Promise<void> {
    const { store } = this.#o;
    for (const rental of store.unfinished) await this.#attempt(`Offer ${rental.offerId}`, () => this.#advance(rental));
    // One rental at a time, so the budget is never promised twice.
    if (store.unfinished.length === 0 && this.#rentals < this.#o.config.MAX_RENTALS) await this.#attempt("Looking for an offer", () => this.#rent());
  }

  // -------------------------------------------------------------- limits

  async limits(offers?: ChainOffer[]): Promise<Limits & { paid: bigint; held: bigint; now: number }> {
    const { config, api, wallet, store } = this.#o;
    const [all, now, account, balance] = await Promise.all([offers ?? wallet.allOffers(), wallet.now(), api.account(), wallet.usdc()]);
    if (!account.apiKey || account.address.toLowerCase() !== wallet.address.toLowerCase()) throw new RefusedError("The API key belongs to another wallet. Run setup again");
    let [paid, held] = [0n, 0n];
    for (const offer of all) {
      const u = used(offer, wallet.address, now, store.has(offer.offerId));
      paid += u.paid;
      held += u.held;
    }
    return {
      budget: config.BUDGET_USDC, maxRental: config.MAX_RENTAL_USDC, paid, held, used: paid + held,
      keyLeft: account.apiKey.spendCap - account.apiKey.used, balance, now,
    };
  }

  /** Every offer on the market, best first, with the reason when the agent may not take it. */
  async choices() {
    const { api, wallet, config } = this.#o;
    const [listed, all] = await Promise.all([api.reservable(), wallet.allOffers()]);
    const limits = await this.limits(all);
    const wish = { model: config.GPU_MODEL, minSeconds: config.MIN_MINUTES * 60, startWithinSeconds: config.START_WITHIN_HOURS * 3600 };
    // Prices and times come from the contract. The API only says which offers the marketplace lists, and the model.
    const byId = new Map(all.map((o) => [o.offerId, o]));
    const choices: Choice[] = listed.flatMap(({ offerId, model }) => {
      const offer = byId.get(offerId);
      return offer ? [{ offer, model, against: reasonAgainst(offer, model, wallet.address, limits.now, limits, wish) }] : [];
    });
    choices.sort((a, b) => Number(!!a.against) - Number(!!b.against) || byPrice(a.offer, b.offer));
    return { limits, choices };
  }

  // -------------------------------------------------------------- one rental

  async #rent() {
    const { store, log } = this.#o;
    const { limits, choices } = await this.choices();
    const best = choices.find((c) => !c.against);
    if (!best) {
      const reasons = choices.slice(0, 5).map((c) => `\n  offer ${c.offer.offerId} (${usdc(totalOf(c.offer))}): ${c.against}`).join("");
      this.#say("market", `No suitable offer yet. Up to ${usdc(available(limits))} can be spent.${reasons}`);
      return;
    }
    const { offer, model } = best;
    log(`Chose offer ${offer.offerId}: ${plainModel(model)}, ${time(offer.startTime)} to ${time(offer.endTime)}, ${usdc(offer.reservationFee)} fee + ${usdc(offer.rentalPrice)} rental`);
    log(`Budget: ${usdc(limits.used)} used + ${usdc(totalOf(offer))} for this rental, of ${usdc(limits.budget)}`);
    const rental: Rental = { offerId: offer.offerId, model, startedAt: limits.now, transactions: [] };
    store.add(rental);
    this.#rentals++;
    await this.#attempt(`Offer ${offer.offerId}`, () => this.#advance(rental));
  }

  async #advance(rental: Rental): Promise<void> {
    const { wallet, log } = this.#o;
    let offer = await wallet.offer(rental.offerId);
    const now = await wallet.now();

    if (offer.state === "Open" && now < offer.startTime) {
      await this.#pay(rental, offer, "reserve", offer.reservationFee, now);
      log(`Reserved offer ${offer.offerId} for ${usdc(offer.reservationFee)}`);
      offer = await wallet.offer(rental.offerId);
    }
    if (offer.state === "Open" && now < offer.startTime) return; // this server has not seen the reservation yet
    if (offer.buyer !== wallet.address) return this.#finish(rental, offer, "Not reserved", 0n);

    if (offer.state === "Reserved") {
      if (now >= offer.startTime) return this.#finish(rental, offer, "Reserved, but not paid in time", 0n);
      await this.#pay(rental, offer, "redeem", offer.rentalPrice, now);
      log(`Paid the rental for offer ${offer.offerId}: ${usdc(offer.rentalPrice)}`);
      return;
    }
    if (offer.state === "Settled") {
      const refund = await this.#o.api.refund(rental.offerId);
      if (refund !== null) this.#finish(rental, offer, offer.outcome, refund);
      return;
    }
    if (offer.state === "Redeemed" && now > offer.startTime + DELIVERY_WINDOW) {
      log(`Offer ${offer.offerId} was not delivered in time. Claiming the refund`);
      rental.transactions.push(...await wallet.execute(await this.#o.api.prepare(rental.offerId, "settle"), "settleNotDelivered", rental.offerId, 0n));
      return;
    }
    if (offer.state === "Active" && now > offer.endTime + REPORT_GRACE) return this.#finish(rental, offer, "Completed, payout to the operator still open", 0n);
    if (!rental.job && now < offer.endTime) await this.#work(rental, offer, now);
  }

  /** The only place that spends money. It checks the limits once more, against the contract as it is now. */
  async #pay(rental: Rental, offer: ChainOffer, action: "reserve" | "redeem", amount: bigint, now: number) {
    const { config, api, wallet, store } = this.#o;
    const limits = await this.limits();
    // This rental is already part of `used`, in full, because it was written down before anything was signed.
    if (limits.used > config.BUDGET_USDC) throw new RefusedError(`Refused to pay: ${usdc(limits.used)} would be used, and the budget is ${usdc(config.BUDGET_USDC)}`);
    if (totalOf(offer) > config.MAX_RENTAL_USDC) throw new RefusedError(`Refused to pay: this rental costs ${usdc(totalOf(offer))}, and the limit is ${usdc(config.MAX_RENTAL_USDC)}`);
    if (now >= offer.startTime) return;
    rental.transactions.push(...await wallet.execute(await api.prepare(offer.offerId, action), action, offer.offerId, amount));
    store.save();
  }

  async #work(rental: Rental, offer: ChainOffer, now: number) {
    const { config, gpu, log } = this.#o;
    if (now < offer.startTime) return this.#say(rental.offerId, `Offer ${offer.offerId} is paid. Waiting for ${time(offer.startTime)}`);
    const access = await gpu.access(rental.offerId);
    if (access.status !== "open" || !access.ssh) return this.#say(rental.offerId, `Offer ${offer.offerId}: access is ${access.status}`);
    log(`Access is open. Running: ${config.JOB}`);
    const result = await gpu.run(access.ssh, config.JOB, (offer.endTime - now) * 1000);
    rental.job = { command: config.JOB, ...result, finishedAt: Math.floor(Date.now() / 1000) };
    log(`Job finished with exit code ${result.exitCode}:\n${result.output.trimEnd()}`);
    log("Waiting for the rental to end and settle");
  }

  #finish(rental: Rental, offer: ChainOffer, outcome: string, refund: bigint) {
    const { store, wallet, log } = this.#o;
    const paid = used(offer, wallet.address, Number.MAX_SAFE_INTEGER, false).paid;
    rental.outcome = outcome;
    rental.finishedAt = Math.floor(Date.now() / 1000);
    store.writeReceipt(rental.offerId, {
      offerId: rental.offerId, model: rental.model, startTime: offer.startTime, endTime: offer.endTime, outcome,
      paid: usdc(paid), refunded: usdc(refund), transactions: rental.transactions, job: rental.job ?? null,
    });
    log(`Offer ${rental.offerId} is over: ${outcome}. Paid ${usdc(paid)}, got back ${usdc(refund)}`);
  }

  // -------------------------------------------------------------- helpers

  async #attempt(what: string, fn: () => Promise<void>) {
    try {
      await fn();
    } catch (err: any) {
      // A refusal means a limit or a safety check: stop instead of trying again.
      if (err instanceof RefusedError) throw err;
      if (err instanceof ApiError && err.status === 401) throw new RefusedError("The API key is invalid, revoked or expired. Run setup again");
      this.#say(what, `${what}: ${err.message}. Trying again`);
    } finally {
      this.#o.store.save();
    }
  }

  /** Logs a message once, until it changes. */
  #say(topic: string, message: string) {
    if (this.#said.get(topic) === message) return;
    this.#said.set(topic, message);
    this.#o.log(message);
  }
}

const plainModel = (model: string | null) => (model ?? "unknown GPU").replace(/[^\x20-\x7E]/g, "?");
