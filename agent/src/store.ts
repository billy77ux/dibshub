import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Meter, Vm } from "./driver.ts";
import type { Traffic } from "./gateway.ts";

export type Result =
  | { kind: "completed" }
  | { kind: "failed"; at: number; reason: string }
  | { kind: "undelivered"; reason: string }
  | { kind: "settled-elsewhere"; reason: string };

/** Everything the agent must remember about a rental to carry on after a crash. Times are unix seconds. */
export interface Rental {
  offerId: string;
  buyer: string;
  startTime: number;
  endTime: number;
  vm?: Vm;
  installedKey?: string;
  /** When the API accepted the delivery report. From here on, outages count as failures. */
  handedOverAt?: number;
  /** When the delivery was confirmed on chain. */
  deliveredAt?: number;
  lastHealthy?: number;
  result?: Result;
  revokedAt?: number;
  reported?: string;
  wipedAt?: number;
  lastMeter?: Meter;
  usage: Traffic & Meter & { availableSeconds: number };
}
export interface BuyerKey { publicKey: string; issuedAt: number }

interface State { rentals: Record<string, Rental>; keys: Record<string, BuyerKey> }

/** A small state file, replaced as a whole so a crash cannot leave half of it. It holds no secrets. */
export class Store {
  readonly #dir: string;
  readonly #state: State;

  constructor(dir: string) {
    this.#dir = dir;
    mkdirSync(join(dir, "receipts"), { recursive: true });
    const file = join(dir, "state.json");
    this.#state = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { rentals: {}, keys: {} };
  }

  get rentals() {
    return Object.values(this.#state.rentals);
  }
  /** Rentals that still need work. */
  get unfinished() {
    return this.rentals.filter((r) => !r.wipedAt || !r.reported);
  }
  rental = (offerId: string): Rental | undefined => this.#state.rentals[offerId];
  key = (offerId: string): BuyerKey | undefined => this.#state.keys[offerId];

  add(rental: Rental) {
    this.#state.rentals[rental.offerId] = rental;
    this.save();
  }
  setKey(offerId: string, key: BuyerKey) {
    this.#state.keys[offerId] = key;
    this.save();
  }
  save() {
    this.#write("state.json", this.#state);
  }
  writeReceipt(offerId: string, receipt: unknown) {
    this.#write(join("receipts", `${offerId}.json`), receipt);
  }

  #write(name: string, value: unknown) {
    const file = join(this.#dir, name);
    const fd = openSync(`${file}.tmp`, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(value, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(`${file}.tmp`, file);
  }
}
