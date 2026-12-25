import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { PrivateKeyAccount } from "viem/accounts";
import { start } from "../../api/test/harness.ts";
import { Agent } from "../src/agent.ts";
import { createApi } from "../src/api.ts";
import { Gateway } from "../src/gateway.ts";
import { Simulation } from "../src/sim/simulation.ts";
import { Store } from "../src/store.ts";

// The agent against the real Step 2 API, Postgres and contract, on a local chain.

let h: Awaited<ReturnType<typeof start>>;
let operator: PrivateKeyAccount, buyer: PrivateKeyAccount;
let operatorToken: string, buyerToken: string, reporterKey: string, gpuId: string, url: string;
let time = 0;
const dir = mkdtempSync(join(tmpdir(), "dibshub-live-api-"));
const RENTAL = 100_000_001n, FEE = 5_000_000n, DEPOSIT = 20_000_000n; // the rental does not divide evenly

const call = async (path: string, token: string, body?: unknown) => {
  const res = await h.call("POST", path, token, body);
  assert.ok(res.status < 300, JSON.stringify(res.body));
  return res;
};

before(async () => {
  h = await start();
  await h.sync();
  [operator, buyer] = await Promise.all([h.wallet(), h.wallet()]);
  await h.mint(operator.address, 10n ** 12n);
  await h.mint(buyer.address, 10n ** 12n);
  const ownerToken = await h.signIn(h.owner);
  [operatorToken, buyerToken] = [await h.signIn(operator), await h.signIn(buyer)];
  await h.sendAll(h.owner, await call("/v1/admin/reporter", ownerToken, { address: h.reporter.address }));
  await h.sendAll(h.owner, await call(`/v1/admin/operators/${operator.address}/approve`, ownerToken));
  reporterKey = (await call("/v1/api-keys", ownerToken, {
    name: "gpu agent", scopes: ["reporter:write"], expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  })).body.key;
  gpuId = (await call("/v1/gpus", operatorToken, { hardwareId: "SIM-1", model: "SIMULATED RTX 4090", memoryGb: 24, region: "test" })).body.gpuId;
  await h.app.listen({ port: 0, host: "127.0.0.1" });
  url = `http://127.0.0.1:${(h.app.server.address() as AddressInfo).port}`;
}, { timeout: 180_000 });
after(async () => {
  await h?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function rental(name: string) {
  const startTime = (await h.chain.now()) + 3600;
  const endTime = startTime + 4 * 3600;
  await h.sendAll(operator, await call("/v1/offers", operatorToken, { gpuId, rentalPrice: String(RENTAL), reservationFee: String(FEE), startTime, endTime }));
  const id = String(await h.hubCall("offerCount", []));
  await h.sendAll(buyer, await call(`/v1/offers/${id}/reserve`, buyerToken));
  await h.sendAll(buyer, await call(`/v1/offers/${id}/redeem`, buyerToken));

  const api = createApi(url, reporterKey);
  const driver = new Simulation();
  const gateway = new Gateway("127.0.0.1", 0);
  const store = new Store(join(dir, name));
  const agent = new Agent({
    api, driver, gateway, store, hub: await api.config(), operator: operator.address, gpuId, publicHost: "127.0.0.1", log: () => {}, now: () => time,
  });
  /** Moves the chain and the agent to a time, and lets the reporter wallet send what the agent asked for. */
  const at = async (t: number) => {
    await h.warp(t);
    time = t;
    for (let i = 0; i < 3; i++) {
      await agent.tick();
      await h.tickReporter();
      await h.tickReporter();
      await h.sync();
    }
  };
  return { id, startTime, endTime, api, driver, gateway, store, at, offer: () => api.offer(id) };
}

test("a completed rental pays the operator", async () => {
  const before = await h.usdcOf(operator.address);
  const r = await rental("completed");
  await r.at(r.startTime - 600);
  assert.equal((await r.offer()).state, "Redeemed");
  await r.at(r.startTime + 1);
  assert.equal((await r.offer()).state, "Active");
  assert.ok(r.store.rental(r.id)!.deliveredAt);
  for (let t = r.startTime + 90; t < r.endTime; t += 3600) {
    r.store.rental(r.id)!.lastHealthy = t - 60; // stands in for the ticks of the past hour
    await r.at(t);
  }
  r.store.rental(r.id)!.lastHealthy = r.endTime - 60;
  await r.at(r.endTime + 1);
  const offer = await r.offer();
  assert.deepEqual([offer.state, offer.outcome], ["Settled", "Completed"]);
  assert.equal(r.store.unfinished.length, 0);
  assert.equal(r.gateway.isOpen, false);
  assert.equal(await h.usdcOf(operator.address) - before, RENTAL + FEE);
});

test("a failure halfway refunds the buyer pro rata, with no dust", async () => {
  const before = await h.usdcOf(buyer.address);
  const r = await rental("failed");
  await r.at(r.startTime - 600);
  await r.at(r.startTime + 1);
  r.store.rental(r.id)!.lastHealthy = r.startTime + 7200 - 60;
  await r.at(r.startTime + 7200); // exactly half
  r.driver.faults.add("gpu");
  await r.at(r.startTime + 7200 + 121);
  const offer = await r.offer() as any;
  assert.deepEqual([offer.state, offer.outcome, offer.failedAt], ["Settled", "FailedMidJob", r.startTime + 7200]);
  assert.equal(r.store.unfinished.length, 0);
  const refund = await h.usdcOf(buyer.address) - before + RENTAL + FEE;
  const expected = FEE + RENTAL / 2n + DEPOSIT / 2n;
  assert.ok(refund - expected >= 0n && refund - expected <= 1n, `${refund}`);
  assert.equal(await h.usdcOf(h.config.HUB_ADDRESS), 0n);
});

test("a wrong or revoked key is refused before any rental starts", async () => {
  const api = createApi(url, `dibs_key_${"x".repeat(43)}`);
  await assert.rejects(api.reports("1"), (e: any) => e.status === 401);
});
