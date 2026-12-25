import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { PrivateKeyAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { loadConfig } from "../src/config.ts";
import { initIndex } from "../src/indexer.ts";
import { start } from "./harness.ts";

// Two marketplaces on two chains, each with its own contract, database and API, asking each other about bookings.

type Market = Awaited<ReturnType<typeof start>>;
let base: Market, robinhood: Market;
let operator: PrivateKeyAccount, buyer: PrivateKeyAccount;
let gpuId: string, from: number;
const token = new Map<Market, { operator: string; buyer: string }>();

before(async () => {
  base = await start(); // one after the other: starting two databases at once overloads a small computer
  robinhood = await start({ chainId: 46630 });
  [operator, buyer] = await Promise.all([base.wallet(), base.wallet()]);
  for (const [market, other] of [[base, robinhood], [robinhood, base]] as const) {
    await other.app.listen({ port: 0, host: "127.0.0.1" });
    market.config.PEER_API_URLS.push(`http://127.0.0.1:${(other.app.server.address() as AddressInfo).port}`);
    for (const { address } of [operator, buyer]) {
      await market.client.setBalance({ address, value: 10n ** 20n });
      await market.mint(address, 1_000_000_000n);
    }
    await market.sendAll(market.owner, await market.call("POST", `/v1/admin/operators/${operator.address}/approve`, await market.signIn(market.owner)));
    token.set(market, { operator: await market.signIn(operator), buyer: await market.signIn(buyer) });
    const gpu = await market.call("POST", "/v1/gpus", token.get(market)!.operator, { hardwareId: "GPU-1", model: "RTX 4090", memoryGb: 24, region: "EU" });
    assert.equal(gpu.status, 201);
    assert.equal(gpu.body.gpuId, gpuId ??= gpu.body.gpuId); // the same GPU has the same id everywhere
  }
  from = Math.floor(Date.now() / 1000) + 7_200;
}, { timeout: 400_000 });

after(async () => {
  await Promise.all([base?.stop(), robinhood?.stop()]);
});

/** The index answers with the time of the last block, so an idle test chain needs a new one. */
const fresh = () => Promise.all([base, robinhood].map(async (m) => {
  await m.client.mine({ blocks: 1 });
  await m.sync();
}));
const prepare = async (market: Market, startTime: number, endTime: number) => {
  await fresh();
  return market.call("POST", "/v1/offers", token.get(market)!.operator, { gpuId, rentalPrice: "10000000", reservationFee: "1000000", startTime, endTime });
};
const create = async (market: Market, startTime: number, endTime: number) => {
  await market.sendAll(operator, await prepare(market, startTime, endTime));
  return String(await market.hubCall("offerCount", []));
};
const reserve = async (market: Market, id: string) => {
  await fresh();
  return market.call("POST", `/v1/offers/${id}/reserve`, token.get(market)!.buyer);
};
const fails = (res: { status: number; body: any }, status: number, code: string) => assert.deepEqual([res.status, res.body.error?.code], [status, code]);

test("each API says which network it is on, and signs people in for that network only", async () => {
  for (const [market, chainId] of [[base, 31337], [robinhood, 46630]] as const) {
    assert.equal((await market.call("GET", "/v1/config")).body.chainId, chainId);
    const { body } = await market.call("POST", "/v1/auth/challenge", undefined, { address: buyer.address });
    assert.match(body.message, new RegExp(`Chain ID: ${chainId}\\b`));
  }
  assert.equal((await robinhood.call("GET", "/v1/account", token.get(base)!.buyer)).status, 401);
});

test("a GPU offered on one network cannot be offered on the other at the same time", async () => {
  const id = await create(base, from, from + 3_600);
  const clash = await prepare(robinhood, from + 3_599, from + 7_200);
  fails(clash, 409, "gpu_booked_elsewhere");
  assert.deepEqual(clash.body.error.details, { chainId: 31337, offerId: id });
  assert.equal((await prepare(robinhood, from + 3_600, from + 7_200)).status, 200); // straight after is fine
  await base.sendAll(operator, await base.call("POST", `/v1/offers/${id}/cancel`, token.get(base)!.operator));
  assert.equal((await prepare(robinhood, from, from + 3_600)).status, 200); // free again
});

test("two overlapping offers made at the same moment: the first one reserved wins", async () => {
  const at = from + 10_000;
  const [one, two] = [await prepare(base, at, at + 600), await prepare(robinhood, at, at + 600)]; // both prepared before either is sent
  await base.sendAll(operator, one);
  await robinhood.sendAll(operator, two);
  const [first, second] = [String(await base.hubCall("offerCount", [])), String(await robinhood.hubCall("offerCount", []))];
  await base.sendAll(buyer, await reserve(base, first));
  fails(await reserve(robinhood, second), 409, "gpu_booked_elsewhere");
});

test("nothing is sold while the other network cannot be asked or is behind", async () => {
  const at = from + 20_000;
  const id = await create(base, at, at + 600);
  await robinhood.db.query("UPDATE chain_state SET synced_time = synced_time - 1000");
  fails(await base.call("POST", `/v1/offers/${id}/reserve`, token.get(base)!.buyer), 503, "peer_unavailable");
  const real = base.config.PEER_API_URLS.splice(0, 1, "http://127.0.0.1:1");
  fails(await reserve(base, id), 503, "peer_unavailable");
  base.config.PEER_API_URLS.splice(0, 1, ...real);
  assert.equal((await reserve(base, id)).status, 200);
});

test("settings: Robinhood needs its own contract, and only test networks are allowed", () => {
  const db = { DATABASE_URL: "postgres://x" };
  assert.deepEqual([loadConfig(db).CHAIN_ID, loadConfig(db).RPC_URL, loadConfig(db).LOG_RANGE], [84532, "https://sepolia.base.org", 200]);
  assert.equal(loadConfig({ ...db, BASE_SEPOLIA_RPC_URL: "https://rpc.example" }).RPC_URL, "https://rpc.example"); // the live service uses this name
  assert.throws(() => loadConfig({ ...db, CHAIN_ID: "46630" }), /HUB_ADDRESS[^]*USDC_ADDRESS[^]*START_BLOCK/);
  const { hub, usdc } = { hub: robinhood.config.HUB_ADDRESS, usdc: robinhood.config.USDC_ADDRESS };
  const c = loadConfig({ ...db, CHAIN_ID: "46630", HUB_ADDRESS: hub, USDC_ADDRESS: usdc, START_BLOCK: "5", PEER_API_URLS: "https://a.example/, https://b.example" });
  assert.deepEqual([c.RPC_URL, c.LOG_RANGE, c.PEER_API_URLS], ["https://rpc.testnet.chain.robinhood.com", 10_000, ["https://a.example", "https://b.example"]]);
  for (const id of ["8453", "4663", "1"]) assert.throws(() => loadConfig({ ...db, CHAIN_ID: id }), /supported test network/);
});

test("a database belongs to one network, even when the contract address is the same on both", async () => {
  await initIndex(base.db, base.config);
  await assert.rejects(initIndex(base.db, { ...base.config, CHAIN_ID: 46630 }), /Use a new database/);

  // The live Base Sepolia database is older than this column. Upgrading it must keep it usable, for Base only.
  const db = await base.db.connect();
  try {
    await db.query("BEGIN");
    await db.query("ALTER TABLE chain_state DROP COLUMN chain_id");
    await db.query(readFileSync(new URL("../migrations/002_chain_id.sql", import.meta.url), "utf8"));
    await initIndex(db as any, { ...base.config, CHAIN_ID: 84532 });
    await assert.rejects(initIndex(db as any, { ...base.config, CHAIN_ID: 46630 }), /Use a new database/);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});
