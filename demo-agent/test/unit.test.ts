import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { encodeFunctionData, parseAbi, type Address } from "viem";
import type { UnsignedTx } from "../src/api.ts";
import { available, byPrice, reasonAgainst, used, type Limits } from "../src/budget.ts";
import { loadConfig } from "../src/config.ts";
import { plain } from "../src/job.ts";
import { openKeystore, readPassword } from "../src/keystore.ts";
import { parseUsdc } from "../src/money.ts";
import { Store } from "../src/store.ts";
import { checkTransactions, hubAbi, usdcAbi, type ChainOffer } from "../src/wallet.ts";

const dir = mkdtempSync(join(tmpdir(), "dibshub-demo-unit-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const ME = "0x00000000000000000000000000000000000000aA" as Address;
const OPERATOR = "0x00000000000000000000000000000000000000bb" as Address;
const NOW = 1_000_000;
const offer = (o: Partial<ChainOffer> = {}): ChainOffer => ({
  offerId: "1", operator: OPERATOR, buyer: "0x0000000000000000000000000000000000000000", state: "Open", outcome: "None",
  startTime: NOW + 600, endTime: NOW + 4200, rentalPrice: 10n, reservationFee: 1n, ...o,
});

test("the budget counts every stage of a rental", () => {
  const cases: [Partial<ChainOffer>, boolean, bigint, bigint][] = [
    [{}, false, 0n, 0n], // someone else's open offer
    [{}, true, 0n, 11n], // about to be reserved: all of it is held
    [{ startTime: NOW }, true, 0n, 0n], // never reserved and too late now
    [{ state: "Reserved", buyer: OPERATOR }, true, 0n, 0n], // somebody else was faster
    [{ state: "Reserved", buyer: ME }, false, 1n, 10n],
    [{ state: "Reserved", buyer: ME, startTime: NOW }, false, 1n, 0n],
    [{ state: "Redeemed", buyer: ME }, false, 11n, 0n],
    [{ state: "Active", buyer: ME }, false, 11n, 0n],
    [{ state: "Settled", outcome: "Completed", buyer: ME }, false, 11n, 0n],
    [{ state: "Settled", outcome: "FailedMidJob", buyer: ME }, false, 11n, 0n], // refunds do not add budget
    [{ state: "Settled", outcome: "NotRedeemed", buyer: ME }, false, 1n, 0n],
  ];
  for (const [change, intended, paid, held] of cases) assert.deepEqual(used(offer(change), ME, NOW, intended), { paid, held }, JSON.stringify({ ...change, intended }));
});

test("an offer is refused for each limit, exactly at the edge", () => {
  const limits: Limits = { budget: 100n, used: 89n, maxRental: 11n, keyLeft: 11n, balance: 11n };
  const wish = { model: "RTX", minSeconds: 3600, startWithinSeconds: 600 };
  const why = (o: Partial<ChainOffer> = {}, l: Partial<Limits> = {}, model: string | null = "rtx") => reasonAgainst(offer(o), model, ME, NOW, { ...limits, ...l }, wish);
  assert.equal(why(), undefined);
  assert.match(why({}, { used: 90n })!, /BUDGET_USDC/);
  assert.match(why({}, { maxRental: 10n })!, /MAX_RENTAL_USDC/);
  assert.match(why({}, { keyLeft: 10n })!, /API key/);
  assert.match(why({}, { balance: 10n })!, /wallet/);
  assert.match(why({}, {}, "other")!, /GPU/);
  assert.match(why({}, {}, null)!, /GPU/);
  assert.match(why({ operator: ME })!, /own offer/);
  assert.match(why({ startTime: NOW + 119 })!, /too soon/);
  assert.match(why({ startTime: NOW + 601, endTime: NOW + 9999 })!, /too late/);
  assert.match(why({ endTime: NOW + 4199 })!, /too short/);
  assert.match(why({ state: "Reserved" })!, /Reserved/);
  assert.equal(available(limits), 11n);
  assert.equal(available({ ...limits, used: 200n }), 0n);
});

test("the cheapest offer per hour comes first", () => {
  const short = offer({ offerId: "short", endTime: NOW + 600 + 1800 }); // 11 for half an hour
  const long = offer({ offerId: "long", rentalPrice: 19n }); // 20 for an hour
  const later = offer({ offerId: "later", rentalPrice: 19n, startTime: NOW + 700, endTime: NOW + 4300 });
  assert.deepEqual([later, short, long].sort(byPrice).map((o) => o.offerId), ["long", "later", "short"]);
});

test("only the exact payment is signed", () => {
  const config = { CHAIN_ID: 84532, HUB_ADDRESS: "0xf96bf61D588C819334bf577372FB977793552BBc" as Address, USDC_ADDRESS: "0x5924d25cAEA4b2eC50510110f39dc0b55C29ae69" as Address };
  const tx = (to: Address, data: `0x${string}`, more: Partial<UnsignedTx> = {}): UnsignedTx => ({ description: "", chainId: 84532, to, data, value: "0", ...more });
  const approve = (amount: bigint, spender: Address = config.HUB_ADDRESS, to: Address = config.USDC_ADDRESS) => tx(to, encodeFunctionData({ abi: usdcAbi, functionName: "approve", args: [spender, amount] }));
  const call = (functionName: "reserve" | "redeem", id = 7n) => encodeFunctionData({ abi: hubAbi, functionName, args: [id] });
  const reserve = tx(config.HUB_ADDRESS, call("reserve"));
  const transfer = tx(config.USDC_ADDRESS, encodeFunctionData({ abi: parseAbi(["function transfer(address, uint256)"]), functionName: "transfer", args: [OPERATOR, 5n] }));
  const check = (txs: UnsignedTx[], pay = 5n) => checkTransactions(txs, "reserve", "7", pay, config);
  check([reserve]);
  check([approve(5n), reserve]);
  const bad: Record<string, UnsignedTx[]> = {
    nothing: [], three: [approve(5n), approve(5n), reserve], "higher approval": [approve(6n), reserve], "unlimited approval": [approve(2n ** 256n - 1n), reserve],
    "approval for someone else": [approve(5n, OPERATOR), reserve], "another token": [approve(5n, config.HUB_ADDRESS, OPERATOR), reserve],
    "a transfer": [transfer, reserve], "only a transfer": [transfer], "another offer": [tx(config.HUB_ADDRESS, call("reserve", 8n))],
    "another action": [tx(config.HUB_ADDRESS, call("redeem"))], "another contract": [tx(OPERATOR, call("reserve"))],
    "another chain": [{ ...reserve, chainId: 1 }], ETH: [{ ...reserve, value: "1" }],
  };
  for (const [name, txs] of Object.entries(bad)) assert.throws(() => check(txs), /Refused to sign/, name);
  assert.throws(() => check([approve(0n), reserve], 0n), /Refused/);
});

test("it opens a keystore made by cast, and only with the right password", async () => {
  const cast = join(homedir(), ".foundry", "bin", process.platform === "win32" ? "cast.exe" : "cast");
  const out = execFileSync(cast, ["wallet", "new", dir, "agent", "--unsafe-password", "test pässword"], { encoding: "utf8" });
  assert.ok(readdirSync(dir).includes("agent"));
  assert.ok(out.includes(openKeystore(join(dir, "agent"), "test pässword").address));
  assert.throws(() => openKeystore(join(dir, "agent"), "wrong"), /password is wrong/);
  assert.throws(() => openKeystore(join(dir, "missing"), "x"), /no keystore/);
  writeFileSync(join(dir, "password"), "\uFEFFtest pässword\r\n"); // as Windows PowerShell writes it
  assert.equal(await readPassword(join(dir, "password")), "test pässword");
});

test("settings: limits are required, sensible and on a test network", () => {
  const ok = { BUDGET_USDC: "25", MAX_RENTAL_USDC: "12.5" };
  assert.equal(loadConfig(ok).MAX_RENTAL_USDC, 12_500_000n);
  for (const [env, error] of [
    [{}, /BUDGET_USDC/], [{ BUDGET_USDC: "25" }, /MAX_RENTAL_USDC/], [{ ...ok, MAX_RENTAL_USDC: "26" }, /must not be above/],
    [{ ...ok, BUDGET_USDC: "0" }, /above zero/], [{ ...ok, BUDGET_USDC: "-5" }, /above zero/], [{ ...ok, BUDGET_USDC: "1e9" }, /above zero/],
    [{ ...ok, CHAIN_ID: "8453" }, /test network/], [{ ...ok, CHAIN_ID: "4663" }, /test network/],
    [{ ...ok, CHAIN_ID: "46630" }, /API_URL[^]*RPC_URL[^]*HUB_ADDRESS[^]*USDC_ADDRESS/], [{ ...ok, API_URL: "http://example.com" }, /https/], [{ ...ok, ACCESS_URL: "http://10.0.0.1" }, /https/],
  ] as const) assert.throws(() => loadConfig(env), error, JSON.stringify(env));
  assert.equal(parseUsdc("0.0000001"), undefined);
});

test("one agent per data folder, and output cannot control the terminal", () => {
  writeFileSync(join(dir, "agent.lock"), String(process.ppid));
  assert.throws(() => new Store(dir).lock(), /already running/);
  writeFileSync(join(dir, "agent.lock"), "999999999");
  new Store(dir).lock();
  assert.equal(plain("a\u001b[2Jb\r\nc\td\u009b"), "a[2Jb\nc\td");
});

test("a data folder belongs to one network", () => {
  const base = "0xf96bf61D588C819334bf577372FB977793552BBc", robinhood = "0x00000000000000000000000000000000000000AA";
  const fresh = join(dir, "robinhood");
  new Store(fresh).claim(46630, robinhood);
  new Store(fresh).claim(46630, robinhood.toLowerCase());
  assert.throws(() => new Store(fresh).claim(84532, base), /separate folder/);
  const old = new Store(join(dir, "old")); // made before there was a second network
  old.add({ offerId: "2", model: null, startedAt: 1, transactions: [] });
  assert.throws(() => old.claim(46630, robinhood), /separate folder/);
  old.claim(84532, base);
});
