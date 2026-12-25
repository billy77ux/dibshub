import { AccessError } from "./access.ts";
import { ApiError, type Api, type HubConfig, type Offer } from "./api.ts";
import type { Log } from "./config.ts";
import type { Driver } from "./driver.ts";
import type { Gateway } from "./gateway.ts";
import type { Rental, Result, Store } from "./store.ts";

/** GPUs whose model starts with this can only be served by the simulation, and no others can. */
export const SIMULATED_PREFIX = "SIMULATED";

export interface Timing {
  /** How long before the start to boot the VM. */
  prepareSeconds: number;
  /** An outage longer than this ends the rental as failed, from the moment it began. */
  outageSeconds: number;
  /** Stop trying to deliver this long before the contract's deadline. */
  deliveryMarginSeconds: number;
  /** How long after a deadline to wait for the chain and the marketplace index to catch up. */
  settleSeconds: number;
  offersEverySeconds: number;
}
export const TIMING: Timing = {
  prepareSeconds: 900, outageSeconds: 120, deliveryMarginSeconds: 60, settleSeconds: 120, offersEverySeconds: 15,
};

const ACCESS_REQUEST_SECONDS = 600;
const MAX_CLOCK_SKEW = 30;
const FINAL = ["Settled", "Cancelled"];
const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface AgentOptions {
  api: Api;
  driver: Driver;
  gateway: Gateway;
  store: Store;
  hub: HubConfig;
  operator: string;
  gpuId: string;
  publicHost: string;
  log: Log;
  timing?: Partial<Timing>;
  now?: () => number;
}

/**
 * Serves one GPU. `tick` looks at the stored state and does the next thing that is due, so a restart simply carries on.
 *
 *   redeemed offer -> boot VM -> open access at the start -> confirm delivery -> meter -> revoke -> report -> wipe
 */
export class Agent {
  readonly #o: AgentOptions;
  readonly #timing: Timing;
  readonly #now: () => number;
  #offers: Offer[] = [];
  #offersAt = -Infinity;
  #firstOpen = "0"; // every offer up to this id is final
  #problems: string[] = ["Not checked yet"];
  #said = new Map<string, string>();

  constructor(options: AgentOptions) {
    this.#o = options;
    this.#timing = { ...TIMING, ...options.timing };
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  health() {
    const busy = this.#o.store.rentals.some((r) => !r.wipedAt);
    return { ok: busy || this.#problems.length === 0, busy, simulated: this.#o.driver.simulated, problems: busy ? [] : this.#problems };
  }

  async tick(): Promise<void> {
    const { store } = this.#o;
    await this.#attempt("offers", "Could not load offers", () => this.#loadOffers());
    for (const rental of store.unfinished) {
      if (!rental.result) await this.#attempt(rental.offerId, `Offer ${rental.offerId}`, () => this.#serve(rental));
      if (rental.result) await this.#close(rental, rental.result);
      store.save();
    }
    // A GPU that has not been wiped takes no new rental.
    if (store.rentals.every((r) => r.wipedAt)) await this.#attempt("next", "Could not check for a rental", () => this.#takeNext());
  }

  /** Accepts the buyer's SSH key. The next tick installs it. */
  requestAccess(signer: string, offerId: string, publicKey: string, issuedAt: number) {
    const { store, gateway, publicHost } = this.#o;
    const now = this.#now();
    const rental = store.rental(offerId);
    const offer = this.#offers.find((o) => o.offerId === offerId && this.#isOurs(o));
    const buyer = rental?.buyer ?? (offer && ["Redeemed", "Active"].includes(offer.state) ? offer.buyer : undefined);
    if (!buyer || buyer !== signer) throw new AccessError(403, "This wallet has no paid rental with this offer id on this GPU.");
    if (issuedAt > now + 60 || issuedAt < now - ACCESS_REQUEST_SECONDS) throw new AccessError(400, "The request is too old. Sign a new one.");
    const { startTime, endTime } = rental ?? offer!;
    const closed = !!rental?.result || now >= endTime;

    const known = store.key(offerId);
    if (known && issuedAt < known.issuedAt) throw new AccessError(409, "A newer request was already received.");
    if (known && issuedAt === known.issuedAt && publicKey !== known.publicKey) throw new AccessError(409, "Sign a new request to change the key.");
    if (!closed && known?.issuedAt !== issuedAt) store.setKey(offerId, { publicKey, issuedAt });

    const open = !closed && !!rental?.handedOverAt && gateway.isOpen && rental.installedKey === publicKey;
    return {
      offerId, startTime, endTime,
      status: closed ? "closed" : open ? "open" : now >= startTime ? "preparing" : "scheduled",
      ssh: open ? { host: publicHost, port: gateway.port, user: rental.vm!.user, hostKey: rental.vm!.hostKey } : null,
      usage: rental?.usage ?? null,
      result: rental?.result ?? null,
    };
  }

  // -------------------------------------------------------------- finding work

  #isOurs = (o: Offer) => o.gpu.gpuId.toLowerCase() === this.#o.gpuId && o.operator === this.#o.operator;

  async #loadOffers() {
    const now = this.#now();
    if (now - this.#offersAt < this.#timing.offersEverySeconds) return;
    const offers: Offer[] = [];
    for (let after: string | null = this.#firstOpen; after !== null;) {
      const page = await this.#o.api.offers(this.#o.operator, after);
      offers.push(...page.offers);
      after = page.next;
    }
    for (const offer of offers) {
      if (!FINAL.includes(offer.state)) break;
      this.#firstOpen = offer.offerId;
    }
    this.#offers = offers.filter((o) => this.#isOurs(o));
    this.#offersAt = now;
  }

  async #takeNext() {
    const { store, driver, api, log } = this.#o;
    const now = this.#now();
    const problems = await driver.checkHost();
    const skew = api.clockSkew();
    if (Math.abs(skew) > MAX_CLOCK_SKEW) problems.push(`This computer's clock is ${skew} seconds off`);
    this.#problems = problems;
    this.#say("health", problems.length ? `NOT READY: ${problems.join("; ")}` : "Health check passed. Waiting for a rental");

    for (const o of this.#offers) {
      if (o.state === "Active" && !store.rental(o.offerId)) {
        this.#say(`lost ${o.offerId}`, `Offer ${o.offerId} is active but this agent has no record of it. Settle it by hand`);
      }
    }
    const next = this.#offers
      .filter((o) => o.state === "Redeemed" && o.buyer && !store.rental(o.offerId))
      .filter((o) => now >= o.startTime - this.#timing.prepareSeconds && now < this.#deliverBy(o))
      .sort((a, b) => a.startTime - b.startTime)[0];
    if (!next) return;
    if ((next.gpu.model ?? "").startsWith(SIMULATED_PREFIX) !== driver.simulated) {
      return this.#say(`kind ${next.offerId}`, driver.simulated
        ? `Refusing offer ${next.offerId}: its GPU is not registered as "${SIMULATED_PREFIX} ...", so a simulation must not serve it`
        : `Refusing offer ${next.offerId}: its GPU is registered as simulated`);
    }
    if (problems.length) return;
    store.add({
      offerId: next.offerId, buyer: next.buyer!, startTime: next.startTime, endTime: next.endTime,
      usage: { availableSeconds: 0, connectedSeconds: 0, connections: 0, bytesFromBuyer: 0, bytesToBuyer: 0, cpuSeconds: 0, networkBytes: 0 },
    });
    log(`Offer ${next.offerId}: preparing for buyer ${next.buyer}`);
  }

  // -------------------------------------------------------------- the rental

  #deliverBy = (r: { startTime: number; endTime: number }) =>
    Math.min(r.startTime + this.#o.hub.deliveryWindowSeconds - this.#timing.deliveryMarginSeconds, r.endTime);

  #finish(r: Rental, result: Result) {
    r.result = result;
    this.#o.log(`Offer ${r.offerId}: ${result.kind}${"reason" in result ? `: ${result.reason}` : ""}`);
  }

  async #serve(r: Rental) {
    const { driver, store, gateway, log } = this.#o;
    const now = this.#now();

    if (!r.vm) {
      if (now >= this.#deliverBy(r)) return this.#finish(r, { kind: "undelivered", reason: "no working VM in time" });
      r.vm = await driver.create(r.offerId, r.endTime);
      r.installedKey = undefined;
      log(`Offer ${r.offerId}: VM is ready with ${r.vm.gpu}`);
      return;
    }

    const key = store.key(r.offerId)?.publicKey;
    if (key && key !== r.installedKey) {
      await this.#attempt(`key ${r.offerId}`, `Offer ${r.offerId}: could not install the buyer's key`, async () => {
        await driver.setBuyerKey(r.offerId, key);
        gateway.disconnect(); // connections made with the previous key
        r.installedKey = key;
        log(`Offer ${r.offerId}: installed the buyer's SSH key`);
      });
    }
    if (now < r.startTime) return;

    if (!r.handedOverAt) return this.#handOver(r, now);
    await this.#watch(r, now);
    if (!r.result) await this.#followOffer(r, now);
  }

  async #handOver(r: Rental, now: number) {
    const { driver, gateway, api, log } = this.#o;
    if (now >= this.#deliverBy(r)) return this.#finish(r, { kind: "undelivered", reason: "delivery could not be reported in time" });
    const health = await driver.check(r.offerId);
    if (!health.ok) {
      gateway.close();
      r.vm = undefined; // nobody has used it yet, so build another
      throw new Error(`the VM is not healthy: ${health.note}`);
    }
    if (!gateway.isOpen) await gateway.open(driver.target(r.offerId), r.endTime - now);
    await api.report(r.offerId, "delivery");
    r.handedOverAt = r.lastHealthy = now;
    log(`Offer ${r.offerId}: access is open${r.installedKey ? "" : ", waiting for the buyer's SSH key"}. Delivery reported`);
  }

  /** Meters usage and detects failures on the operator's side, including the agent itself having been down. */
  async #watch(r: Rental, now: number) {
    const { driver, gateway } = this.#o;
    const until = Math.min(now, r.endTime);
    const lastHealthy = r.lastHealthy!;
    const failed = (reason: string) => this.#finish(r, { kind: "failed", at: Math.max(lastHealthy, r.startTime), reason });

    let health: { ok: boolean; note?: string } = { ok: false };
    if (now < r.endTime) {
      health = await driver.check(r.offerId).catch((err) => ({ ok: false, note: describe(err) }));
      if (health.ok && !gateway.isOpen) {
        await gateway.open(driver.target(r.offerId), r.endTime - now).catch((err) => {
          // The buyer can stop the VM's SSH server, so only a port this machine cannot open is the operator's fault.
          if (err.code) health = { ok: false, note: `access port: ${err.code}` };
        });
      }
      if (health.note) this.#say(`health ${r.offerId}`, `Offer ${r.offerId}: ${health.note}`);
    }
    if (until - lastHealthy > this.#timing.outageSeconds) return failed(health.note ?? "the agent or its machine was down");
    if (health.ok || now >= r.endTime) {
      r.usage.availableSeconds += until - lastHealthy;
      r.lastHealthy = until;
    }
    await this.#meter(r);
    if (now >= r.endTime) this.#finish(r, { kind: "completed" });
  }

  async #meter(r: Rental) {
    const traffic = this.#o.gateway.take();
    for (const name of ["connectedSeconds", "connections", "bytesFromBuyer", "bytesToBuyer"] as const) r.usage[name] += traffic[name];
    const meter = await this.#o.driver.meter(r.offerId).catch(() => undefined);
    if (!meter) return;
    for (const name of ["cpuSeconds", "networkBytes"] as const) {
      const last = r.lastMeter?.[name] ?? 0;
      r.usage[name] += meter[name] >= last ? meter[name] - last : meter[name]; // the counters restart with the VM
    }
    r.lastMeter = meter;
  }

  /** Waits for the delivery to be confirmed on chain, and notices when someone else ends the rental. */
  async #followOffer(r: Rental, now: number) {
    const { api, log } = this.#o;
    const offer = await api.offer(r.offerId);
    if (FINAL.includes(offer.state)) return this.#finish(r, { kind: "settled-elsewhere", reason: `the offer is already ${offer.state} (${offer.outcome})` });
    if (r.deliveredAt) return;
    if (offer.state === "Active") {
      r.deliveredAt = now;
      return log(`Offer ${r.offerId}: delivery confirmed on chain`);
    }
    if (now > r.startTime + this.#o.hub.deliveryWindowSeconds + this.#timing.settleSeconds) {
      return this.#finish(r, { kind: "undelivered", reason: "the delivery report did not reach the chain in time" });
    }
    // Repeating the report returns the existing one, and queues a new one if that failed.
    const report = await api.report(r.offerId, "delivery");
    if (report.status === "failed") log(`Offer ${r.offerId}: delivery report failed: ${report.error}`);
  }

  // -------------------------------------------------------------- the end

  /** Revoke, report, wipe. Each step is retried on every tick until it works, and one failing does not stop the others. */
  async #close(r: Rental, result: Result) {
    const { driver, gateway, store, log } = this.#o;
    const id = r.offerId;
    if (!r.revokedAt) {
      gateway.close();
      await this.#attempt(`revoke ${id}`, `Offer ${id}: could not switch the VM off`, async () => {
        await this.#meter(r);
        await driver.powerOff(id);
        r.revokedAt = this.#now();
        log(`Offer ${id}: access revoked`);
      });
      store.save();
    }
    if (!r.reported) {
      await this.#attempt(`report ${id}`, `Offer ${id}: could not report the result`, () => this.#report(r, result));
      store.save();
    }
    if (!r.wipedAt) {
      await this.#attempt(`wipe ${id}`, `Offer ${id}: WIPE FAILED, so this GPU takes no new rentals`, async () => {
        await driver.wipe(id);
        r.wipedAt = this.#now();
        log(`Offer ${id}: disk and GPU memory wiped`);
      });
    }
    if (r.wipedAt && r.reported) {
      const { vm: _vm, installedKey: _key, lastMeter: _meter, lastHealthy: _healthy, ...receipt } = r;
      store.writeReceipt(id, { gpuId: this.#o.gpuId, simulated: driver.simulated, ...receipt });
      log(`Offer ${id}: finished. ${r.reported}`);
    }
  }

  async #report(r: Rental, result: Result) {
    const { api, hub } = this.#o;
    const now = this.#now();
    const offer = await api.offer(r.offerId);
    if (FINAL.includes(offer.state)) {
      r.reported = `Settled on chain as ${offer.outcome}`;
      return;
    }
    if (offer.state !== "Active") {
      // Never confirmed: nothing to report. After the deadline anyone can settle it, which refunds the buyer.
      if (now > r.startTime + hub.deliveryWindowSeconds + this.#timing.settleSeconds) r.reported = "Not delivered. Settle the offer to refund the buyer";
      return;
    }
    try {
      const report = result.kind === "completed"
        ? await api.report(r.offerId, "completion")
        : await api.report(r.offerId, "failure", result.kind === "failed" ? result.at : r.lastHealthy ?? r.startTime);
      this.#say(`report ${r.offerId}`, `Offer ${r.offerId}: ${report.action} is ${report.status}${report.error ? `: ${report.error}` : ""}`);
    } catch (err) {
      if (!(err instanceof ApiError) || !["report_period_ended", "already_reported"].includes(err.code)) throw err;
      r.reported = `NEEDS ATTENTION: ${err.message}`;
    }
  }

  // -------------------------------------------------------------- logging

  async #attempt(topic: string, what: string, fn: () => unknown) {
    try {
      await fn();
      this.#said.delete(`error ${topic}`);
    } catch (err) {
      if (err instanceof ApiError && ["invalid_state", "window_not_started"].includes(err.code)) return; // the index or the chain is a moment behind
      this.#say(`error ${topic}`, `${what}: ${describe(err)}`);
    }
  }

  /** Logs a message once, until it changes. */
  #say(topic: string, message: string) {
    if (this.#said.get(topic) === message) return;
    this.#said.set(topic, message);
    this.#o.log(message);
  }
}
