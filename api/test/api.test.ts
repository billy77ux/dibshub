import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { PrivateKeyAccount } from "viem/accounts";
import { loadConfig } from "../src/config.ts";
import { rebuild } from "../src/indexer.ts";
import { withTx } from "../src/db.ts";
import { start } from "./harness.ts";

const RENTAL = 100_000_000n;
const FEE = 5_000_000n;
const DEPOSIT = 20_000_000n;

let h: Awaited<ReturnType<typeof start>>;
let operator: PrivateKeyAccount;
let buyer: PrivateKeyAccount;
let ownerToken: string;
let operatorToken: string;
let buyerToken: string;
let reporterKey: string;

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const fails = (res: { status: number; body: any }, status: number, code: string) =>
  assert.deepEqual([res.status, res.body?.error?.code], [status, code], JSON.stringify(res.body));

let gpuCount = 0;
/** Registers a new GPU and puts a 4-hour offer for it on chain, starting an hour from now. */
async function newOffer(window: { start?: number; end?: number; gpuId?: string } = {}) {
  const now = await h.chain.now();
  const start = window.start ?? now + 3600;
  const end = window.end ?? start + 4 * 3600;
  const gpuId = window.gpuId ?? (await h.call("POST", "/v1/gpus", operatorToken, {
    hardwareId: `GPU-${++gpuCount}`, model: "RTX 4090", memoryGb: 24, region: "eu-west",
  })).body.gpuId;
  await h.sendAll(operator, await h.call("POST", "/v1/offers", operatorToken, {
    gpuId, rentalPrice: RENTAL.toString(), reservationFee: FEE.toString(), startTime: start, endTime: end,
  }));
  return { id: String(await h.hubCall("offerCount", [])), start, end, gpuId };
}
const act = async (account: PrivateKeyAccount, token: string, id: string, action: string) =>
  h.sendAll(account, await h.call("POST", `/v1/offers/${id}/${action}`, token));
const offer = async (id: string) => (await h.call("GET", `/v1/offers/${id}`)).body;
const redeemed = async () => {
  const o = await newOffer();
  await act(buyer, buyerToken, o.id, "reserve");
  await act(buyer, buyerToken, o.id, "redeem");
  return o;
};
const report = async (id: string, kind: string, body?: unknown) => {
  const res = await h.call("POST", `/v1/offers/${id}/reports/${kind}`, reporterKey, body);
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await h.tickReporter(); // send
  await h.tickReporter(); // see the receipt
  await h.sync();
  return res.body;
};
const newKey = async (token: string, scopes: string[], spendCap?: bigint) =>
  h.call("POST", "/v1/api-keys", token, { name: "agent", scopes, spendCap: spendCap?.toString(), expiresAt: inDays(1) });

before(async () => {
  h = await start();
  await h.sync();
  [operator, buyer] = await Promise.all([h.wallet(), h.wallet()]);
  await h.mint(operator.address, 10n ** 12n);
  await h.mint(buyer.address, 10n ** 12n);
  ownerToken = await h.signIn(h.owner);
  operatorToken = await h.signIn(operator);
  buyerToken = await h.signIn(buyer);
}, { timeout: 180_000 });
after(() => h?.stop());

// ------------------------------------------------------------------ setup of roles

test("reporter stays off until the owner moves the role to the separate wallet", async () => {
  reporterKey = (await newKey(ownerToken, ["reporter:write"])).body.key;
  const status = await h.call("GET", "/v1/admin/reporter", ownerToken);
  assert.equal(status.body.ready, false);
  assert.match(status.body.reason, /setReporter/);
  fails(await h.call("POST", "/v1/admin/reporter", ownerToken, { address: h.owner.address }), 400, "reporter_must_be_separate");
  await h.sendAll(h.owner, await h.call("POST", "/v1/admin/reporter", ownerToken, { address: h.reporter.address }));
  assert.equal((await h.call("GET", "/v1/admin/reporter", ownerToken)).body.ready, true);
  assert.equal((await h.call("GET", "/v1/config")).body.reporter, h.reporter.address);
});

test("operator approval: apply, reject, reapply, approve, revoke", async () => {
  const application = { name: "Acme GPUs", contact: "ops@example.com", details: "8 GPUs" };
  const status = async () => (await h.call("GET", "/v1/operators/application", operatorToken)).body.status;
  fails(await h.call("POST", "/v1/gpus", operatorToken, { hardwareId: "x", model: "x", memoryGb: 1, region: "x" }), 403, "operator_not_approved");

  assert.equal((await h.call("POST", "/v1/operators/application", operatorToken, application)).status, 201);
  assert.equal(await status(), "pending");
  fails(await h.call("POST", `/v1/admin/operators/${operator.address}/approve`, operatorToken), 403, "admin_only");
  fails(await h.call("GET", "/v1/admin/operators", buyerToken), 403, "admin_only");

  await h.call("POST", `/v1/admin/operators/${operator.address}/reject`, ownerToken, { reason: "Need more detail" });
  assert.equal(await status(), "rejected");
  await h.call("POST", "/v1/operators/application", operatorToken, application);
  assert.equal(await status(), "pending");

  // Preparing the approval changes nothing until the owner's transaction is on chain.
  const approval = await h.call("POST", `/v1/admin/operators/${operator.address}/approve`, ownerToken);
  assert.equal(await status(), "pending");
  await h.sendAll(h.owner, approval);
  assert.equal(await status(), "approved");
  assert.equal((await h.call("GET", "/v1/admin/operators?status=approved", ownerToken)).body.operators.length, 1);

  const existing = await newOffer();
  await h.sendAll(h.owner, await h.call("POST", `/v1/admin/operators/${operator.address}/revoke`, ownerToken));
  assert.equal(await status(), "revoked");
  fails(await h.call("POST", "/v1/offers", operatorToken, {
    gpuId: existing.gpuId, rentalPrice: "1", reservationFee: "1", startTime: existing.end, endTime: existing.end + 1,
  }), 403, "operator_not_approved");
  // As in the contract, existing offers keep working after a revocation.
  assert.equal((await offer(existing.id)).reservable, true);
  await act(buyer, buyerToken, existing.id, "reserve");
  await h.sendAll(h.owner, await h.call("POST", `/v1/admin/operators/${operator.address}/approve`, ownerToken));
});

// ------------------------------------------------------------------ sign-in and API keys

test("sign-in challenges are single-use and need the right wallet", async () => {
  const { body: c } = await h.call("POST", "/v1/auth/challenge", undefined, { address: buyer.address });
  const wrong = await operator.signMessage({ message: c.message });
  fails(await h.call("POST", "/v1/auth/session", undefined, { challengeId: c.challengeId, signature: wrong }), 401, "invalid_signature");
  const right = await buyer.signMessage({ message: c.message });
  fails(await h.call("POST", "/v1/auth/session", undefined, { challengeId: c.challengeId, signature: right }), 401, "invalid_signature");

  const temporary = await h.signIn(buyer);
  assert.equal((await h.call("GET", "/v1/account", temporary)).status, 200);
  assert.equal((await h.call("DELETE", "/v1/auth/session", temporary)).status, 204);
  fails(await h.call("GET", "/v1/account", temporary), 401, "unauthenticated");
  fails(await h.call("GET", "/v1/account"), 401, "unauthenticated");
});

test("API keys: scopes, expiry, revocation, and no stored secret", async () => {
  const idempotencyKey = randomUUID();
  const body = { name: "reader", scopes: ["account:read"], expiresAt: inDays(1) };
  const created = await h.call("POST", "/v1/api-keys", buyerToken, body, idempotencyKey);
  const key: string = created.body.key;
  assert.match(key, /^dibs_key_/);
  const replay = await h.call("POST", "/v1/api-keys", buyerToken, body, idempotencyKey);
  assert.deepEqual([replay.body.id, replay.body.key], [created.body.id, null]);
  const dump = JSON.stringify([
    (await h.db.query("SELECT * FROM api_keys")).rows, (await h.db.query("SELECT * FROM idempotency_keys")).rows,
    (await h.db.query("SELECT * FROM sessions")).rows,
  ]);
  assert.ok(!dump.includes(key) && !dump.includes(buyerToken));

  assert.equal((await h.call("GET", "/v1/account", key)).body.address, buyer.address);
  fails(await h.call("POST", "/v1/offers/1/reserve", key), 403, "missing_scope");
  fails(await h.call("POST", "/v1/api-keys", key, body), 403, "session_required");
  fails(await h.call("DELETE", `/v1/api-keys/${created.body.id}`, operatorToken), 404, "api_key_not_found");

  fails(await h.call("POST", "/v1/api-keys", buyerToken, { ...body, expiresAt: inDays(-1) }), 400, "invalid_expiry");
  fails(await h.call("POST", "/v1/api-keys", buyerToken, { ...body, expiresAt: inDays(400) }), 400, "invalid_expiry");
  fails(await newKey(buyerToken, ["reservations:write"]), 400, "invalid_spend_cap");
  fails(await newKey(buyerToken, ["account:read"], 1n), 400, "invalid_spend_cap");
  fails(await newKey(buyerToken, ["reporter:write"]), 403, "admin_only");

  assert.equal((await h.call("DELETE", `/v1/api-keys/${created.body.id}`, buyerToken)).status, 204);
  fails(await h.call("GET", "/v1/account", key), 401, "unauthenticated");
  const short = (await newKey(buyerToken, ["account:read"])).body;
  await h.db.query("UPDATE api_keys SET expires_at = now() - interval '1 second' WHERE id = $1", [short.id]);
  fails(await h.call("GET", "/v1/account", short.key), 401, "unauthenticated");
});

// ------------------------------------------------------------------ spending caps

test("spending cap: holds, spends, releases and never double counts", async () => {
  const [a, b, c] = [await newOffer(), await newOffer(), await newOffer()];
  const { key, id } = (await newKey(buyerToken, ["account:read", "reservations:write"], FEE * 2n + RENTAL)).body;
  const usage = async () => {
    const k = (await h.call("GET", "/v1/api-keys", buyerToken)).body.apiKeys.find((x: any) => x.id === id);
    return [BigInt(k.held), BigInt(k.spent)];
  };

  const prepared = await h.call("POST", `/v1/offers/${a.id}/reserve`, key);
  await h.call("POST", `/v1/offers/${a.id}/reserve`, key); // preparing the same payment again is not a second spend
  assert.deepEqual(await usage(), [FEE, 0n]);
  await h.sendAll(buyer, prepared);
  assert.deepEqual(await usage(), [0n, FEE]);
  await act(buyer, key, a.id, "redeem");
  assert.deepEqual(await usage(), [0n, FEE + RENTAL]);

  await h.call("POST", `/v1/offers/${b.id}/reserve`, key);
  fails(await h.call("POST", `/v1/offers/${c.id}/reserve`, key), 403, "spend_cap_exceeded");
  // Another key of the same wallet cannot prepare the same payment.
  const other = (await newKey(buyerToken, ["reservations:write"], FEE)).body.key;
  fails(await h.call("POST", `/v1/offers/${b.id}/reserve`, other), 409, "prepared_by_another_key");

  // The hold on b is released once the operator cancels it, because the payment can no longer happen.
  await act(operator, operatorToken, b.id, "cancel");
  assert.deepEqual(await usage(), [0n, FEE + RENTAL]);
  assert.equal((await h.call("POST", `/v1/offers/${c.id}/reserve`, key)).status, 200);
});

test("spending cap holds under concurrent requests", async () => {
  const offers = [];
  for (let i = 0; i < 4; i++) offers.push(await newOffer());
  const key = (await newKey(buyerToken, ["reservations:write"], FEE * 2n)).body.key;
  const results = await Promise.all(offers.map((o) => h.call("POST", `/v1/offers/${o.id}/reserve`, key)));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 403, 403]);
});

test("an unused hold is released when the window starts", async () => {
  const o = await newOffer();
  const { key } = (await newKey(buyerToken, ["account:read", "reservations:write"], FEE)).body;
  await h.call("POST", `/v1/offers/${o.id}/reserve`, key);
  const used = async () => (await h.call("GET", "/v1/account", key)).body.apiKey.used;
  assert.equal(await used(), FEE.toString());
  await h.warp(o.start - 1);
  assert.equal(await used(), FEE.toString());
  await h.warp(o.start);
  assert.equal(await used(), "0");
});

// ------------------------------------------------------------------ idempotency

test("idempotency: required, replayed, and tied to one request and caller", async () => {
  const o = await newOffer();
  const url = `/v1/offers/${o.id}/reserve`;
  fails(await h.call("POST", url, buyerToken, undefined, null), 400, "idempotency_key_required");

  const key = randomUUID();
  const first = await h.call("POST", url, buyerToken, undefined, key);
  assert.equal(first.status, 200);
  await h.sendAll(buyer, first);
  const replay = await h.call("POST", url, buyerToken, undefined, key); // a fresh request would now get 409
  assert.deepEqual([replay.status, replay.body, replay.headers["idempotent-replayed"]], [200, first.body, "true"]);
  fails(await h.call("POST", url, buyerToken, undefined, randomUUID()), 409, "invalid_state");
  fails(await h.call("POST", `/v1/offers/${o.id}/redeem`, buyerToken, undefined, key), 422, "idempotency_key_reused");
  fails(await h.call("POST", url, operatorToken, undefined, key), 409, "invalid_state"); // another caller's key is separate
});

test("idempotency: concurrent duplicates do the work once, and failures can be retried", async () => {
  const key = randomUUID();
  const body = { name: "burst", scopes: ["account:read"], expiresAt: inDays(1) };
  const results = await Promise.all(Array.from({ length: 8 }, () => h.call("POST", "/v1/api-keys", buyerToken, body, key)));
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
  assert.equal(results.filter((r) => r.body.key).length, 1);
  assert.equal((await h.db.query("SELECT 1 FROM api_keys WHERE name = 'burst'")).rowCount, 1);

  const poor = await h.wallet();
  const token = await h.signIn(poor);
  const o = await newOffer();
  const retry = randomUUID();
  fails(await h.call("POST", `/v1/offers/${o.id}/reserve`, token, undefined, retry), 409, "insufficient_usdc");
  await h.mint(poor.address, FEE);
  assert.equal((await h.call("POST", `/v1/offers/${o.id}/reserve`, token, undefined, retry)).status, 200);
});

// ------------------------------------------------------------------ offers

test("offers: rules, double-booking, listing and cancellation", async () => {
  const o = await newOffer();
  const row = await offer(o.id);
  assert.deepEqual([row.state, row.deposit, row.depositBps, row.gpu.model, row.reservable], ["Open", DEPOSIT.toString(), 2000, "RTX 4090", true]);
  const make = (body: object) => h.call("POST", "/v1/offers", operatorToken, {
    gpuId: o.gpuId, rentalPrice: "1", reservationFee: "1", startTime: o.end, endTime: o.end + 60, ...body,
  });
  fails(await make({ startTime: o.end - 1 }), 409, "gpu_double_booked");
  fails(await make({ startTime: 1, endTime: 2 }), 400, "invalid_window");
  fails(await make({ endTime: o.end }), 400, "invalid_window");
  fails(await make({ rentalPrice: "0" }), 400, "invalid_price");
  fails(await make({ reservationFee: "0" }), 400, "invalid_price");
  fails(await make({ rentalPrice: "1.5" }), 400, "invalid_request");
  fails(await make({ gpuId: `0x${"11".repeat(32)}` }), 409, "gpu_not_registered");
  assert.equal((await make({})).status, 200); // straight after the first window is fine

  // An operator can still go around the API. The marketplace then refuses to sell the overlapping offer.
  const direct = h.chain.hubTx("", "createOffer", [o.gpuId, RENTAL, FEE, BigInt(o.start + 60), BigInt(o.end)]);
  await h.sendAll(operator, { status: 200, body: { transactions: await h.chain.withPayment(operator.address, DEPOSIT, direct) } });
  const second = String(await h.hubCall("offerCount", []));
  assert.deepEqual([(await offer(second)).gpu.doubleBooked, (await offer(o.id)).reservable], [true, true]);
  fails(await h.call("POST", `/v1/offers/${second}/reserve`, buyerToken), 409, "gpu_double_booked");
  const ids = async (query: string) => (await h.call("GET", `/v1/offers?operator=${operator.address}&limit=100${query}`)).body.offers.map((x: any) => x.offerId);
  assert.ok((await ids("")).includes(o.id) && !(await ids("")).includes(second));
  assert.ok((await ids("&reservable=false")).includes(second));

  fails(await h.call("POST", `/v1/offers/${o.id}/cancel`, buyerToken), 403, "not_operator");
  await act(operator, operatorToken, o.id, "cancel");
  assert.equal((await offer(o.id)).state, "Cancelled");
  assert.equal((await offer(second)).reservable, true); // the clash is gone
  fails(await h.call("POST", `/v1/offers/${o.id}/reserve`, buyerToken), 409, "invalid_state");
  fails(await h.call("POST", "/v1/offers/999999/reserve", buyerToken), 404, "offer_not_found");
});

test("deposit rate changes apply to new offers only", async () => {
  const old = await newOffer();
  await h.sendAll(h.owner, await h.call("POST", "/v1/admin/deposit-bps", ownerToken, { depositBps: 5000 }));
  const fresh = await newOffer();
  assert.deepEqual([(await offer(old.id)).deposit, (await offer(fresh.id)).deposit], ["20000000", "50000000"]);
  await h.sendAll(h.owner, await h.call("POST", "/v1/admin/deposit-bps", ownerToken, { depositBps: 2000 }));
  fails(await h.call("POST", "/v1/admin/deposit-bps", ownerToken, { depositBps: 10_001 }), 400, "invalid_request");
});

// ------------------------------------------------------------------ outcomes

test("only the reserving buyer can redeem, and only before the start", async () => {
  const o = await newOffer();
  fails(await h.call("POST", `/v1/offers/${o.id}/redeem`, buyerToken), 409, "invalid_state");
  await act(buyer, buyerToken, o.id, "reserve");
  fails(await h.call("POST", `/v1/offers/${o.id}/reserve`, operatorToken), 409, "invalid_state");
  fails(await h.call("POST", `/v1/offers/${o.id}/redeem`, operatorToken), 403, "not_buyer");
  fails(await h.call("POST", `/v1/offers/${o.id}/settle`, buyerToken), 409, "too_early");
  await h.warp(o.start);
  fails(await h.call("POST", `/v1/offers/${o.id}/redeem`, buyerToken), 409, "window_already_started");

  const before = await h.usdcOf(operator.address);
  await act(buyer, buyerToken, o.id, "settle"); // anyone can trigger it
  assert.equal((await offer(o.id)).outcome, "NotRedeemed");
  assert.equal(await h.usdcOf(operator.address), before + FEE + DEPOSIT);
});

test("no delivery within 10 minutes refunds the buyer with the deposit", async () => {
  const o = await redeemed();
  await h.warp(o.start + 600);
  const early = await h.call("POST", `/v1/offers/${o.id}/settle`, buyerToken);
  assert.equal(early.body.error.details.availableAt, o.start + 601);
  await h.warp(o.start + 601);
  fails(await h.call("POST", `/v1/offers/${o.id}/reports/delivery`, reporterKey), 409, "delivery_deadline_passed");
  const before = await h.usdcOf(buyer.address);
  await act(buyer, buyerToken, o.id, "settle");
  assert.equal((await offer(o.id)).outcome, "NotDelivered");
  assert.equal(await h.usdcOf(buyer.address), before + FEE + RENTAL + DEPOSIT);
});

test("the reporter wallet confirms delivery and reports a failure", async () => {
  const o = await redeemed();
  fails(await h.call("POST", `/v1/offers/${o.id}/reports/delivery`, reporterKey), 409, "window_not_started");
  await h.warp(o.start);
  fails(await h.call("POST", `/v1/offers/${o.id}/reports/delivery`, operatorToken), 403, "admin_only");
  const job = await report(o.id, "delivery");
  assert.deepEqual([(await offer(o.id)).state, job.action], ["Active", "confirmDelivery"]);

  fails(await h.call("POST", `/v1/offers/${o.id}/reports/failure`, reporterKey, { failedAt: o.start + 3600 }), 400, "invalid_failure_time");
  await h.warp(o.start + 7200);
  const before = [await h.usdcOf(operator.address), await h.usdcOf(buyer.address)] as const;
  await report(o.id, "failure", { failedAt: o.start + 3600 }); // 25% used
  const settled = await offer(o.id);
  assert.deepEqual([settled.outcome, settled.failedAt], ["FailedMidJob", o.start + 3600]);
  assert.deepEqual(settled.payout, {
    operatorFee: "0", operatorRental: "25000000", operatorDeposit: "5000000",
    buyerFee: "5000000", buyerRental: "75000000", buyerDeposit: "15000000",
  });
  assert.equal(await h.usdcOf(operator.address), before[0] + 30_000_000n);
  assert.equal(await h.usdcOf(buyer.address), before[1] + 95_000_000n);
  const { events } = settled;
  assert.deepEqual(events.map((e: any) => e.name), [
    "OfferCreated", "OfferReserved", "OfferRedeemed", "DeliveryConfirmed", "FailureReported", "OfferSettled", "PayoutSent", "PayoutSent",
  ]);
});

test("completion: by the reporter, or by anyone after the grace period", async () => {
  const o = await redeemed();
  const p = await newOffer({ start: o.start, end: o.end });
  await act(buyer, buyerToken, p.id, "reserve");
  await act(buyer, buyerToken, p.id, "redeem");
  await h.warp(o.start);
  await report(o.id, "delivery");
  await report(p.id, "delivery");
  await h.warp(o.end);
  await report(o.id, "completion");
  assert.equal((await offer(o.id)).outcome, "Completed");
  await h.warp(o.end + 3600);
  fails(await h.call("POST", `/v1/offers/${p.id}/settle`, operatorToken), 409, "too_early");
  await h.warp(o.end + 3601);
  fails(await h.call("POST", `/v1/offers/${p.id}/reports/failure`, reporterKey, { failedAt: o.end }), 409, "report_period_ended");
  await act(operator, operatorToken, p.id, "settle");
  assert.equal((await offer(p.id)).outcome, "Completed");
  assert.ok((await h.call("GET", "/v1/reservations", buyerToken)).body.reservations.some((r: any) => r.offerId === o.id));
});

// ------------------------------------------------------------------ reporter queue

test("reporter: duplicates share a job, conflicts are refused, stuck transactions are replaced", async () => {
  const o = await redeemed();
  await h.warp(o.start);
  const url = `/v1/offers/${o.id}/reports`;
  const [x, y] = await Promise.all([h.call("POST", `${url}/delivery`, reporterKey), h.call("POST", `${url}/delivery`, reporterKey)]);
  assert.equal(x.body.jobId, y.body.jobId);

  await h.client.setAutomine(false);
  try {
    await h.tickReporter();
    await h.tickReporter(); // too soon to replace it
    const job = async () => (await h.db.query("SELECT * FROM reporter_jobs WHERE id = $1", [x.body.jobId])).rows[0];
    const first = await job();
    assert.deepEqual([first.status, first.tx_hashes.length], ["sent", 1]);
    await h.db.query("UPDATE reporter_jobs SET sent_at = now() - interval '1 minute' WHERE id = $1", [x.body.jobId]);
    await h.tickReporter();
    const second = await job();
    assert.equal(second.tx_hashes.length, 2);
    assert.equal(second.nonce, first.nonce);
    assert.ok(BigInt(second.max_fee) > BigInt(first.max_fee));
    await h.client.mine({ blocks: 1 });
    await h.tickReporter();
    assert.equal((await job()).status, "confirmed");
  } finally {
    await h.client.setAutomine(true);
  }

  const failedAt = o.start + 1;
  await h.warp(o.start + 10);
  await h.call("POST", `${url}/failure`, reporterKey, { failedAt });
  fails(await h.call("POST", `${url}/completion`, reporterKey), 409, "already_reported");
  fails(await h.call("POST", `${url}/failure`, reporterKey, { failedAt: failedAt + 1 }), 409, "already_reported");
  await h.tickReporter();
  await h.tickReporter();
  await h.sync();
  assert.equal((await offer(o.id)).failedAt, failedAt);
});

test("reporter: an action the contract rejects is marked failed, not retried forever", async () => {
  const o = await redeemed();
  await h.warp(o.start);
  const { body: job } = await h.call("POST", `/v1/offers/${o.id}/reports/delivery`, reporterKey);
  await h.warp(o.start + 601); // the deadline passes while it is queued
  await h.tickReporter();
  const { body } = await h.call("GET", `/v1/offers/${o.id}/reports`, reporterKey);
  assert.deepEqual([body.reports[0].jobId, body.reports[0].status, body.reports[0].error], [job.jobId, "failed", "Contract rejected it: DeliveryDeadlinePassed"]);
});

// ------------------------------------------------------------------ event sync

test("sync: the index matches the contract and can be rebuilt from events", async () => {
  const snapshot = async () => JSON.stringify([
    (await h.db.query("SELECT * FROM offers ORDER BY offer_id")).rows, (await h.db.query("SELECT * FROM operators ORDER BY address")).rows,
    (await h.db.query("SELECT owner, reporter, deposit_bps FROM chain_state")).rows,
  ]);
  const { rows } = await h.db.query("SELECT * FROM offers");
  assert.equal(rows.length, Number(await h.hubCall("offerCount", [])));
  for (const row of rows) {
    const o = await h.chain.getOffer(BigInt(row.offer_id));
    assert.deepEqual([row.state, row.operator, row.gpu_id, row.deposit, row.start_time], [o.state, o.operator, o.gpuId, o.deposit.toString(), o.startTime]);
  }
  const before = await snapshot();
  await withTx(h.db, rebuild);
  assert.equal(await snapshot(), before);
});

test("sync: a chain reorganisation undoes replaced events", async () => {
  const o = await newOffer();
  const { key } = (await newKey(buyerToken, ["account:read", "reservations:write"], FEE)).body;
  const snapshot = await h.client.snapshot();
  await act(buyer, key, o.id, "reserve");
  assert.equal((await offer(o.id)).state, "Reserved");
  await h.client.revert({ id: snapshot });
  await h.client.mine({ blocks: 10, interval: 3 });
  await h.sync();
  const row = await offer(o.id);
  assert.deepEqual([row.state, row.buyer], ["Open", null]);
  assert.equal((await h.call("GET", "/v1/account", key)).body.apiKey.used, FEE.toString()); // held again, not lost
});

test("sync: incomplete RPC answers neither erase nor skip events", async () => {
  const real = h.chain.client.getLogs;
  const o = await newOffer();
  await h.client.mine({ blocks: 1 });
  h.chain.client.getLogs = (async () => []) as any;
  await assert.rejects(h.sync(), /incomplete logs/);
  h.chain.client.getLogs = real;
  assert.equal((await offer(o.id)).state, "Open");

  // The node leaves out only the newest event. The next pass picks it up.
  const reservation = await h.call("POST", `/v1/offers/${o.id}/reserve`, buyerToken);
  for (const { to, data } of reservation.body.transactions) await h.send(buyer, { to, data });
  h.chain.client.getLogs = (async (args: any) => (await (real as any)(args)).filter((l: any) => l.eventName !== "OfferReserved" || l.args.offerId !== BigInt(o.id))) as any;
  await h.sync();
  assert.equal((await offer(o.id)).state, "Open");
  h.chain.client.getLogs = real;
  await h.client.mine({ blocks: 1 });
  await h.sync();
  assert.equal((await offer(o.id)).state, "Reserved");
});

test("sync: catching up stays within the RPC's block range limit", async () => {
  const real = h.chain.client.getLogs;
  const ranges: number[] = [];
  h.chain.client.getLogs = ((args: any) => {
    ranges.push(Number(args.toBlock - args.fromBlock) + 1);
    return (real as any)(args);
  }) as any;
  try {
    await h.client.mine({ blocks: 700, interval: 2 });
    await h.sync();
    const o = await newOffer();
    assert.equal((await offer(o.id)).state, "Open");
    const { synced_block } = (await h.db.query("SELECT synced_block FROM chain_state")).rows[0];
    assert.equal(synced_block, Number(await h.client.getBlockNumber()));
  } finally {
    h.chain.client.getLogs = real;
  }
  assert.ok(ranges.length >= 5 && Math.max(...ranges) <= 200, String(ranges));
});

// ------------------------------------------------------------------ safety

test("bad configuration is reported without printing the secret", () => {
  const secret = "0xnot-a-real-key-but-still-private";
  assert.throws(() => loadConfig({ DATABASE_URL: "postgres://x", REPORTER_PRIVATE_KEY: secret }), (err: Error) =>
    err.message.includes("REPORTER_PRIVATE_KEY") && !err.message.includes(secret));
});

test("requests are rate limited", async () => {
  const hit = () => h.app.inject({ method: "POST", url: "/v1/auth/challenge", payload: { address: buyer.address }, remoteAddress: "192.0.2.1" });
  const codes = [];
  for (let i = 0; i < 21; i++) codes.push((await hit()).statusCode);
  assert.deepEqual([codes[19], codes[20]], [200, 429]);
});
