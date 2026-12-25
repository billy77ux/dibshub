import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

export interface JobResult { command: string; exitCode: number | null; output: string; finishedAt: number }

/** What the agent remembers about a rental. The money itself is always read from the contract. */
export interface Rental {
  offerId: string;
  model: string | null;
  /** Written before the first signature, so a crash halfway still counts against the budget. */
  startedAt: number;
  transactions: string[];
  job?: JobResult;
  outcome?: string;
  finishedAt?: number;
}

export class Store {
  readonly #dir: string;
  readonly #rentals: Record<string, Rental>;

  constructor(dir: string) {
    this.#dir = dir;
    mkdirSync(join(dir, "receipts"), { recursive: true });
    const file = join(dir, "rentals.json");
    this.#rentals = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }

  get rentals() {
    return Object.values(this.#rentals);
  }
  get unfinished() {
    return this.rentals.filter((r) => !r.finishedAt);
  }
  has = (offerId: string) => offerId in this.#rentals;
  add(rental: Rental) {
    this.#rentals[rental.offerId] = rental;
    this.save();
  }
  save() {
    this.#write("rentals.json", this.#rentals);
  }
  writeReceipt(offerId: string, receipt: unknown) {
    this.#write(join("receipts", `${offerId}.json`), receipt);
  }

  /**
   * Offer numbers start at 1 on every network, so a data folder belongs to one contract. Folders from before there was
   * a second network belong to Base Sepolia.
   */
  claim(chainId: number, hub: string): void {
    const file = join(this.#dir, "network");
    const current = `${chainId}:${hub.toLowerCase()}`;
    const owner = existsSync(file) ? readFileSync(file, "utf8").trim() : this.rentals.length || this.apiKey ? "84532:0xf96bf61d588c819334bf577372fb977793552bbc" : current;
    if (owner !== current) throw new Error(`This DATA_DIR holds rentals from another network (${owner}). Use a separate folder for each network`);
    writeFileSync(file, current);
  }

  get apiKey(): string | undefined {
    const file = join(this.#dir, "api-key");
    return existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
  }
  set apiKey(key: string | undefined) {
    const file = join(this.#dir, "api-key");
    if (key) writeFileSync(file, key, { mode: 0o600 });
    else rmSync(file, { force: true });
  }

  /** One agent at a time: two would each think that the whole budget is theirs. */
  lock(): void {
    const file = join(this.#dir, "agent.lock");
    if (existsSync(file)) {
      const pid = Number(readFileSync(file, "utf8"));
      if (pid && pid !== process.pid && isRunning(pid)) throw new Error(`Another agent is already running with this data folder (process ${pid})`);
      rmSync(file, { force: true });
    }
    writeFileSync(file, String(process.pid), { flag: "wx" });
    process.once("exit", () => rmSync(file, { force: true }));
  }

  /** Replaces the whole file, so a crash cannot leave half of it. */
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

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err.code === "EPERM";
  }
}
