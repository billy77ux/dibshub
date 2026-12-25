import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { encodeAbiParameters, getAddress, isAddress, isHex, keccak256, type Address, type Hex } from "viem";
import { z } from "zod";
import {
  authenticate, createChallenge, hashToken, holdSpend, newToken, openSession, SCOPES, type Principal, type Scope,
} from "./auth.ts";
import { DELIVERY_WINDOW, REPORT_GRACE, type Chain, type UnsignedTx } from "./chain.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { ApiError, describe } from "./errors.ts";
import { idempotent, type Result } from "./idempotency.ts";
import { checkPeers } from "./peers.ts";
import { queueReport, reporterAccount, reporterStatus } from "./reporter.ts";

const MAX_INDEX_LAG = 120;
const MAX_KEY_DAYS = 365;

const zAddress = z.string().refine((v) => isAddress(v), "must be an address").transform((v) => getAddress(v) as Address);
const zAmount = z.string().regex(/^\d{1,30}$/, "must be a whole number of base units, as a string").transform(BigInt);
const zTime = z.number().int().positive().max(32_503_680_000); // unix seconds, up to the year 3000
const zOfferId = z.object({ id: z.string().regex(/^[1-9]\d{0,30}$/).transform(BigInt) });
const zText = (max: number) => z.string().trim().min(1).max(max);
const zHex = z.string().max(20_000).refine((v) => isHex(v), "must be hex").transform((v) => v as Hex);

/** The on-chain id of a GPU. It includes the operator, so nobody can register another operator's GPU id. */
export const gpuIdOf = (operator: Address, hardwareId: string) =>
  keccak256(encodeAbiParameters([{ type: "address" }, { type: "string" }], [operator, hardwareId]));

const offerJson = (r: any) => ({
  offerId: r.offer_id, state: r.state, outcome: r.outcome, reservable: r.reservable,
  operator: r.operator, operatorApproved: r.operator_approved, buyer: r.buyer,
  gpu: { gpuId: r.gpu_id, registered: r.gpu_registered, doubleBooked: r.double_booked, model: r.model, memoryGb: r.memory_gb, region: r.region },
  rentalPrice: r.rental_price, reservationFee: r.reservation_fee, deposit: r.deposit, depositBps: r.deposit_bps,
  startTime: r.start_time, endTime: r.end_time, deliveredAt: r.delivered_at, failedAt: r.failed_at, payout: r.payout,
});
const jobJson = (r: any) => ({
  jobId: String(r.id), offerId: r.offer_id, action: r.action, failedAt: r.failed_at, status: r.status,
  txHash: r.tx_hashes.at(-1) ?? null, error: r.error,
});
const transactions = (txs: UnsignedTx[]): Result => ({ body: { transactions: txs } });

export async function buildApp(deps: { db: Db; chain: Chain; config: Config; logger?: boolean }) {
  const { db, chain, config } = deps;
  const app = Fastify({
    logger: deps.logger ?? false,
    trustProxy: config.TRUST_PROXY && ((_address: string, hop: number) => hop === 0), // only the proxy directly in front
    bodyLimit: 64 * 1024,
  });

  app.setErrorHandler((err: any, req, reply) => {
    const send = (status: number, code: string, message: string, details?: unknown) =>
      reply.code(status).send({ error: { code, message, details } });
    if (err instanceof ApiError) return send(err.status, err.code, err.message, err.details);
    if (err instanceof z.ZodError) {
      return send(400, "invalid_request", "The request is not valid.", err.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
    }
    if (err.code === "23505") return send(409, "conflict", "Another request changed this at the same time. Try again.");
    if (err.statusCode >= 400 && err.statusCode < 500) return send(err.statusCode, err.statusCode === 429 ? "rate_limited" : "invalid_request", err.message);
    req.log.error(describe(err));
    return send(500, "internal_error", "Something went wrong. It is safe to retry with the same Idempotency-Key.");
  });
  app.setNotFoundHandler((_, reply) => reply.code(404).send({ error: { code: "not_found", message: "No such endpoint." } }));

  await app.register(cors, { origin: config.CORS_ORIGINS, methods: ["GET", "POST", "DELETE"], exposedHeaders: ["Idempotent-Replayed"] });
  await app.register(rateLimit, { max: 120, timeWindow: "1 minute" });

  /** An authenticated, idempotent write. */
  const write = async (
    req: FastifyRequest, reply: FastifyReply, scope: Scope | "session", fn: (who: Principal, tx: PoolClient) => Promise<Result>,
  ) => {
    const who = await authenticate(db, req, scope);
    return idempotent(db, req, reply, who, (tx) => fn(who, tx));
  };
  const requireAdmin = async (who: Principal) => {
    if (who.address !== (await chain.owner())) throw new ApiError(403, "admin_only", "Only the contract owner can do this.");
  };
  const adminWrite = (req: FastifyRequest, reply: FastifyReply, fn: (who: Principal, tx: PoolClient) => Promise<Result>) =>
    write(req, reply, "session", async (who, tx) => {
      await requireAdmin(who);
      return fn(who, tx);
    });
  const listing = async (offerId: bigint) => {
    const { rows } = await db.query("SELECT * FROM offer_listing WHERE offer_id = $1", [offerId.toString()]);
    if (!rows[0]) throw new ApiError(404, "offer_not_found", "This offer does not exist or is not indexed yet.");
    return rows[0];
  };

  // ---------------------------------------------------------------- service

  app.get("/health", { config: { rateLimit: false } }, async () => {
    const { rows } = await db.query("SELECT synced_block, synced_time FROM chain_state");
    return { ok: true, syncedBlock: rows[0].synced_block, indexLagSeconds: Math.max(0, Math.floor(Date.now() / 1000) - rows[0].synced_time) };
  });

  app.get("/v1/config", async () => {
    const { rows } = await db.query("SELECT * FROM chain_state");
    return {
      chainId: config.CHAIN_ID, hub: config.HUB_ADDRESS, usdc: config.USDC_ADDRESS, usdcDecimals: 6,
      owner: rows[0].owner, reporter: rows[0].reporter, depositBps: rows[0].deposit_bps,
      deliveryWindowSeconds: DELIVERY_WINDOW, reportGraceSeconds: REPORT_GRACE, syncedBlock: rows[0].synced_block,
    };
  });

  // ---------------------------------------------------------------- sign-in and API keys

  const authLimit = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };

  app.post("/v1/auth/challenge", authLimit, async (req) => {
    const { address } = z.object({ address: zAddress }).parse(req.body);
    return createChallenge(db, config, address);
  });

  app.post("/v1/auth/session", authLimit, async (req) => {
    const { challengeId, signature } = z.object({ challengeId: z.uuid(), signature: zHex }).parse(req.body);
    return openSession(db, chain, challengeId, signature);
  });

  app.delete("/v1/auth/session", async (req, reply) => {
    await authenticate(db, req, "session");
    await db.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(req.headers.authorization!.slice(7))]);
    return reply.code(204).send();
  });

  app.post("/v1/api-keys", (req, reply) =>
    write(req, reply, "session", async (who, tx) => {
      const input = z.object({
        name: zText(100),
        scopes: z.array(z.enum(SCOPES)).min(1).transform((s) => [...new Set(s)]),
        spendCap: zAmount.optional(),
        expiresAt: z.iso.datetime({ offset: true }).transform((v) => new Date(v)),
      }).parse(req.body);
      const lifetime = input.expiresAt.getTime() - Date.now();
      if (lifetime <= 0 || lifetime > MAX_KEY_DAYS * 86_400_000) {
        throw new ApiError(400, "invalid_expiry", `expiresAt must be in the future and within ${MAX_KEY_DAYS} days.`);
      }
      if (input.scopes.includes("reservations:write") !== (input.spendCap !== undefined)) {
        throw new ApiError(400, "invalid_spend_cap", "spendCap is required with the reservations:write scope, and only allowed with it.");
      }
      if (input.scopes.includes("reporter:write")) await requireAdmin(who);
      const token = newToken("key");
      const { rows } = await tx.query(
        `INSERT INTO api_keys (token_hash, hint, address, name, scopes, spend_cap, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [hashToken(token), token.slice(-4), who.address, input.name, input.scopes, (input.spendCap ?? 0n).toString(), input.expiresAt],
      );
      return {
        status: 201,
        body: { id: rows[0].id, key: null, note: "The key was shown once, in the first response. If you lost it, revoke this one and create another." },
        secret: { key: token, note: "Store this key now. It cannot be shown again." },
      };
    }));

  app.get("/v1/api-keys", async (req) => {
    const who = await authenticate(db, req, "session");
    const { rows } = await db.query(
      `SELECT k.*, COALESCE(sum(s.amount) FILTER (WHERE s.status = 'spent'), 0) AS spent,
              COALESCE(sum(s.amount) FILTER (WHERE s.status = 'held'), 0) AS held
       FROM api_keys k LEFT JOIN spend_status s ON s.api_key_id = k.id
       WHERE k.address = $1 GROUP BY k.id ORDER BY k.created_at DESC`,
      [who.address],
    );
    return {
      apiKeys: rows.map((k) => ({
        id: k.id, name: k.name, hint: k.hint, scopes: k.scopes, spendCap: k.spend_cap, spent: k.spent, held: k.held,
        expiresAt: k.expires_at, revokedAt: k.revoked_at, lastUsedAt: k.last_used_at, createdAt: k.created_at,
      })),
    };
  });

  app.delete("/v1/api-keys/:id", async (req, reply) => {
    const who = await authenticate(db, req, "session");
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { rowCount } = await db.query(
      "UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1 AND address = $2", [id, who.address],
    );
    if (!rowCount) throw new ApiError(404, "api_key_not_found", "This wallet has no such API key.");
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- operator approval

  app.post("/v1/operators/application", (req, reply) =>
    write(req, reply, "session", async (who, tx) => {
      const input = z.object({ name: zText(100), contact: zText(200), details: zText(2_000) }).parse(req.body);
      if (await chain.isApproved(who.address)) throw new ApiError(409, "already_approved", "This wallet is already an approved operator.");
      await tx.query(
        `INSERT INTO operator_applications (address, name, contact, details) VALUES ($1, $2, $3, $4)
         ON CONFLICT (address) DO UPDATE SET name = excluded.name, contact = excluded.contact, details = excluded.details,
           status = 'pending', reject_reason = NULL, updated_at = now()`,
        [who.address, input.name, input.contact, input.details],
      );
      return { status: 201, body: { address: who.address, status: "pending" } };
    }));

  // Approval lives on chain: an operator is approved once the OperatorApprovalUpdated event has been indexed.
  const applicationSql = `
    SELECT COALESCE(a.address, o.address) AS address, a.name, a.contact, a.details, a.reject_reason AS "rejectReason", a.created_at AS "createdAt",
           CASE WHEN o.approved THEN 'approved' WHEN a.status = 'rejected' THEN 'rejected'
                WHEN o.approved = false AND (a.address IS NULL OR a.updated_at < to_timestamp(e.block_time)) THEN 'revoked'
                ELSE 'pending' END AS status
    FROM operator_applications a FULL JOIN operators o ON o.address = a.address
    LEFT JOIN LATERAL (
      SELECT block_time FROM chain_events
      WHERE name = 'OperatorApprovalUpdated' AND args->>'operator' = o.address
      ORDER BY block_number DESC, log_index DESC LIMIT 1
    ) e ON true`;

  app.get("/v1/operators/application", async (req) => {
    const who = await authenticate(db, req, "session");
    const { rows } = await db.query(`SELECT * FROM (${applicationSql}) x WHERE address = $1`, [who.address]);
    if (!rows[0]) throw new ApiError(404, "application_not_found", "This wallet has not applied.");
    return rows[0];
  });

  app.get("/v1/admin/operators", async (req) => {
    const who = await authenticate(db, req, "session");
    await requireAdmin(who);
    const { status } = z.object({ status: z.enum(["pending", "approved", "rejected", "revoked"]).optional() }).parse(req.query);
    const { rows } = await db.query(
      `SELECT * FROM (${applicationSql}) x WHERE $1::text IS NULL OR status = $1 ORDER BY "createdAt" NULLS LAST LIMIT 500`, [status ?? null],
    );
    return { operators: rows };
  });

  const operatorParam = (req: FastifyRequest) => z.object({ address: zAddress }).parse(req.params).address;

  app.post("/v1/admin/operators/:address/approve", (req, reply) =>
    adminWrite(req, reply, async () => {
      const operator = operatorParam(req);
      if (await chain.isApproved(operator)) throw new ApiError(409, "already_approved", "This operator is already approved.");
      return transactions([chain.hubTx(`Approve operator ${operator}`, "setOperatorApproval", [operator, true])]);
    }));

  app.post("/v1/admin/operators/:address/revoke", (req, reply) =>
    adminWrite(req, reply, async () => {
      const operator = operatorParam(req);
      if (!(await chain.isApproved(operator))) throw new ApiError(409, "not_approved", "This operator is not approved.");
      return transactions([chain.hubTx(`Revoke operator ${operator}. Existing offers continue`, "setOperatorApproval", [operator, false])]);
    }));

  app.post("/v1/admin/operators/:address/reject", (req, reply) =>
    adminWrite(req, reply, async (_, tx) => {
      const operator = operatorParam(req);
      const { reason } = z.object({ reason: zText(500) }).parse(req.body);
      if (await chain.isApproved(operator)) throw new ApiError(409, "already_approved", "This operator is approved. Revoke it instead.");
      const { rowCount } = await tx.query(
        "UPDATE operator_applications SET status = 'rejected', reject_reason = $2, updated_at = now() WHERE address = $1", [operator, reason],
      );
      if (!rowCount) throw new ApiError(404, "application_not_found", "This wallet has not applied.");
      return { body: { address: operator, status: "rejected" } };
    }));

  app.post("/v1/admin/deposit-bps", (req, reply) =>
    adminWrite(req, reply, async () => {
      const { depositBps } = z.object({ depositBps: z.number().int().min(0).max(10_000) }).parse(req.body);
      return transactions([chain.hubTx(`Set the deposit for new offers to ${depositBps} basis points`, "setDepositBps", [depositBps])]);
    }));

  app.post("/v1/admin/reporter", (req, reply) =>
    adminWrite(req, reply, async (who) => {
      const { address } = z.object({ address: zAddress }).parse(req.body);
      if (address === who.address) throw new ApiError(400, "reporter_must_be_separate", "The reporter must not be the owner's wallet.");
      return transactions([chain.hubTx(`Make ${address} the reporter`, "setReporter", [address])]);
    }));

  app.get("/v1/admin/reporter", async (req) => {
    const who = await authenticate(db, req, "session");
    await requireAdmin(who);
    const account = reporterAccount(config);
    const { rows } = await db.query("SELECT * FROM reporter_jobs ORDER BY id DESC LIMIT 100");
    return { address: account?.address ?? null, ...(await reporterStatus(chain, account)), jobs: rows.map(jobJson) };
  });

  // ---------------------------------------------------------------- GPUs and offers

  app.post("/v1/gpus", (req, reply) =>
    write(req, reply, "offers:write", async (who, tx) => {
      const input = z.object({ hardwareId: zText(200), model: zText(100), memoryGb: z.number().int().min(1).max(100_000), region: zText(100) }).parse(req.body);
      if (!(await chain.isApproved(who.address))) throw new ApiError(403, "operator_not_approved", "Only approved operators can register GPUs.");
      const gpuId = gpuIdOf(who.address, input.hardwareId);
      const { rowCount } = await tx.query(
        "INSERT INTO gpus (gpu_id, operator, hardware_id, model, memory_gb, region) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
        [gpuId, who.address, input.hardwareId, input.model, input.memoryGb, input.region],
      );
      if (!rowCount) throw new ApiError(409, "gpu_already_registered", "This GPU is already registered.", { gpuId });
      return { status: 201, body: { gpuId } };
    }));

  app.get("/v1/gpus", async (req) => {
    const who = await authenticate(db, req, "offers:write");
    const { rows } = await db.query(
      `SELECT gpu_id AS "gpuId", hardware_id AS "hardwareId", model, memory_gb AS "memoryGb", region FROM gpus WHERE operator = $1 ORDER BY created_at`,
      [who.address],
    );
    return { gpus: rows };
  });

  /** Live offers for one GPU that overlap a time. The marketplace's APIs on other networks ask this. */
  app.get("/v1/gpus/:gpuId/bookings", { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } }, async (req) => {
    const { gpuId } = z.object({ gpuId: z.string().regex(/^0x[0-9a-fA-F]{64}$/).toLowerCase() }).parse(req.params);
    const q = z.object({ operator: zAddress, from: z.coerce.number().pipe(zTime), to: z.coerce.number().pipe(zTime) }).parse(req.query);
    const { rows } = await db.query(
      `SELECT o.offer_id AS "offerId", o.state, o.start_time AS "startTime", o.end_time AS "endTime" FROM offers o CROSS JOIN chain_state c
       WHERE o.operator = $1 AND o.gpu_id = $2 AND o.start_time < $4 AND $3 < o.end_time
         AND (o.state IN ('Reserved', 'Redeemed', 'Active') OR (o.state = 'Open' AND o.start_time > c.synced_time))
       ORDER BY o.offer_id LIMIT 100`,
      [q.operator, gpuId, q.from, q.to],
    );
    const { synced_time } = (await db.query("SELECT synced_time FROM chain_state")).rows[0];
    return { chainId: config.CHAIN_ID, indexLagSeconds: Math.max(0, Math.floor(Date.now() / 1000) - synced_time), bookings: rows };
  });

  app.post("/v1/offers", (req, reply) =>
    write(req, reply, "offers:write", async (who, tx) => {
      const input = z.object({
        gpuId: zHex, rentalPrice: zAmount, reservationFee: zAmount, startTime: zTime, endTime: zTime,
      }).parse(req.body);
      if (input.rentalPrice === 0n || input.reservationFee === 0n) throw new ApiError(400, "invalid_price", "The rental price and reservation fee must be above zero.");
      if (input.endTime <= input.startTime) throw new ApiError(400, "invalid_window", "endTime must be after startTime.");
      const [approved, now, deposit] = await Promise.all([
        chain.isApproved(who.address), chain.now(), chain.requiredDeposit(input.rentalPrice),
      ]);
      if (!approved) throw new ApiError(403, "operator_not_approved", "Only approved operators can create offers.");
      if (input.startTime <= now) throw new ApiError(400, "invalid_window", "startTime must be in the future.");
      const gpu = await tx.query("SELECT 1 FROM gpus WHERE gpu_id = $1 AND operator = $2", [input.gpuId, who.address]);
      if (!gpu.rowCount) throw new ApiError(409, "gpu_not_registered", "Register this GPU first.");
      const clash = (await tx.query(
        `SELECT offer_id FROM offers WHERE operator = $1 AND gpu_id = $2 AND start_time < $4 AND $3 < end_time
           AND (state IN ('Reserved', 'Redeemed', 'Active') OR (state = 'Open' AND start_time > $5)) LIMIT 1`,
        [who.address, input.gpuId, input.startTime, input.endTime, now],
      )).rows[0];
      if (clash) throw new ApiError(409, "gpu_double_booked", "This GPU already has an offer at that time.", { offerId: clash.offer_id });
      await checkPeers(config, { operator: who.address, gpuId: input.gpuId, from: input.startTime, to: input.endTime, committed: false });
      const call = chain.hubTx("Create the offer and pay the deposit", "createOffer", [
        input.gpuId, input.rentalPrice, input.reservationFee, BigInt(input.startTime), BigInt(input.endTime),
      ]);
      const txs = await chain.withPayment(who.address, deposit, call);
      return { body: { deposit: deposit.toString(), transactions: txs } };
    }));

  app.get("/v1/offers", async (req) => {
    const q = z.object({
      reservable: z.enum(["true", "false"]).default("true"), // false also returns offers that cannot be reserved
      operator: zAddress.optional(),
      model: zText(100).optional(),
      after: z.string().regex(/^\d{1,31}$/).default("0"),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    }).parse(req.query);
    const { rows } = await db.query(
      `SELECT * FROM offer_listing
       WHERE offer_id > $1 AND ($2 = 'false' OR reservable) AND ($3::text IS NULL OR operator = $3) AND ($4::text IS NULL OR model ILIKE $4)
       ORDER BY offer_id LIMIT $5`,
      [q.after, q.reservable, q.operator ?? null, q.model?.replace(/[\\%_]/g, "\\$&") ?? null, q.limit],
    );
    return { offers: rows.map(offerJson), next: rows.length === q.limit ? rows.at(-1).offer_id : null };
  });

  app.get("/v1/offers/:id", async (req) => {
    const { id } = zOfferId.parse(req.params);
    const row = await listing(id);
    const { rows } = await db.query(
      `SELECT name, args, tx_hash AS "txHash", block_number AS "blockNumber", block_time AS "blockTime"
       FROM chain_events WHERE offer_id = $1 ORDER BY block_number, log_index`,
      [id.toString()],
    );
    return { ...offerJson(row), events: rows };
  });

  app.post("/v1/offers/:id/cancel", (req, reply) =>
    write(req, reply, "offers:write", async (who) => {
      const { id } = zOfferId.parse(req.params);
      const offer = await chain.getOffer(id);
      if (offer.operator !== who.address) throw new ApiError(403, "not_operator", "Only this offer's operator can cancel it.");
      if (offer.state !== "Open") throw new ApiError(409, "invalid_state", `The offer is ${offer.state}. Only open offers can be cancelled.`, { state: offer.state });
      return transactions([chain.hubTx("Cancel the offer and reclaim the deposit", "cancelOffer", [id])]);
    }));

  // ---------------------------------------------------------------- reservations

  app.post("/v1/offers/:id/reserve", (req, reply) =>
    write(req, reply, "reservations:write", async (who, tx) => {
      const { id } = zOfferId.parse(req.params);
      const [offer, now, row, state] = await Promise.all([
        chain.getOffer(id), chain.now(), listing(id), db.query("SELECT synced_time FROM chain_state"),
      ]);
      if (now - state.rows[0].synced_time > MAX_INDEX_LAG) throw new ApiError(503, "index_behind", "The marketplace is catching up with the chain. Try again shortly.");
      if (offer.state !== "Open") throw new ApiError(409, "invalid_state", `The offer is ${offer.state}, not open.`, { state: offer.state });
      if (now >= offer.startTime) throw new ApiError(409, "window_already_started", "This offer has already started.");
      if (!row.gpu_registered) throw new ApiError(409, "gpu_not_registered", "This offer's GPU is not registered in the marketplace.");
      if (row.double_booked) throw new ApiError(409, "gpu_double_booked", "This GPU has another offer at an overlapping time.");
      await checkPeers(config, { operator: offer.operator, gpuId: offer.gpuId, from: offer.startTime, to: offer.endTime, committed: true });
      await holdSpend(tx, who, id, "reserve", offer.reservationFee);
      const call = chain.hubTx(`Reserve offer ${id}`, "reserve", [id]);
      return { body: { amount: offer.reservationFee.toString(), transactions: await chain.withPayment(who.address, offer.reservationFee, call) } };
    }));

  app.post("/v1/offers/:id/redeem", (req, reply) =>
    write(req, reply, "reservations:write", async (who, tx) => {
      const { id } = zOfferId.parse(req.params);
      const [offer, now] = await Promise.all([chain.getOffer(id), chain.now()]);
      if (offer.state !== "Reserved") throw new ApiError(409, "invalid_state", `The offer is ${offer.state}, not reserved.`, { state: offer.state });
      if (offer.buyer !== who.address) throw new ApiError(403, "not_buyer", "Only the buyer who reserved this offer can redeem it.");
      if (now >= offer.startTime) throw new ApiError(409, "window_already_started", "It is too late to redeem this reservation.");
      await holdSpend(tx, who, id, "redeem", offer.rentalPrice);
      const call = chain.hubTx(`Pay the rental for offer ${id}`, "redeem", [id]);
      return { body: { amount: offer.rentalPrice.toString(), transactions: await chain.withPayment(who.address, offer.rentalPrice, call) } };
    }));

  app.get("/v1/reservations", async (req) => {
    const who = await authenticate(db, req, "account:read");
    const { rows } = await db.query("SELECT * FROM offer_listing WHERE buyer = $1 ORDER BY offer_id DESC LIMIT 500", [who.address]);
    return { reservations: rows.map(offerJson) };
  });

  app.get("/v1/account", async (req) => {
    const who = await authenticate(db, req, "account:read");
    const { rows } = await db.query("SELECT amount FROM withdrawals WHERE address = $1", [who.address]);
    let apiKey = null;
    if (who.keyId) {
      const k = (await db.query(
        `SELECT spend_cap, expires_at, (SELECT COALESCE(sum(amount), 0) FROM spend_status WHERE api_key_id = k.id AND status <> 'released') AS used
         FROM api_keys k WHERE id = $1`, [who.keyId],
      )).rows[0];
      apiKey = { id: who.keyId, scopes: who.scopes, spendCap: k.spend_cap, used: k.used, expiresAt: k.expires_at };
    }
    return { address: who.address, pendingWithdrawal: rows[0]?.amount ?? "0", apiKey };
  });

  // ---------------------------------------------------------------- settlement

  app.post("/v1/offers/:id/settle", (req, reply) =>
    write(req, reply, "settlements:write", async () => {
      const { id } = zOfferId.parse(req.params);
      const [offer, now] = await Promise.all([chain.getOffer(id), chain.now()]);
      // The timeout settlements the contract lets anyone call, with the first second each one is allowed.
      const rule = {
        Reserved: { fn: "settleNotRedeemed", from: offer.startTime },
        Redeemed: { fn: "settleNotDelivered", from: offer.startTime + DELIVERY_WINDOW + 1 },
        Active: { fn: "settleCompleted", from: offer.endTime + REPORT_GRACE + 1 },
      }[offer.state as "Reserved"] as { fn: "settleNotRedeemed" | "settleNotDelivered" | "settleCompleted"; from: number } | undefined;
      if (!rule) throw new ApiError(409, "invalid_state", `The offer is ${offer.state}. There is nothing to settle.`, { state: offer.state });
      if (now < rule.from) throw new ApiError(409, "too_early", "This offer cannot be settled yet.", { availableAt: rule.from });
      return transactions([chain.hubTx(`Settle offer ${id}`, rule.fn, [id])]);
    }));

  app.post("/v1/withdrawals", (req, reply) =>
    write(req, reply, "settlements:write", async (who) => {
      const amount = await chain.pendingWithdrawal(who.address);
      if (amount === 0n) throw new ApiError(409, "nothing_to_withdraw", "This wallet has no pending payouts.");
      return { body: { amount: amount.toString(), transactions: [chain.hubTx("Withdraw pending payouts", "withdraw")] } };
    }));

  // ---------------------------------------------------------------- reporter wallet

  const report = (req: FastifyRequest, reply: FastifyReply, action: "confirmDelivery" | "reportFailure" | "settleCompleted") =>
    write(req, reply, "reporter:write", async (who, tx) => {
      const { id } = zOfferId.parse(req.params);
      const failedAt = action === "reportFailure" ? z.object({ failedAt: zTime }).parse(req.body).failedAt : undefined;
      await requireAdmin(who); // also stops keys issued by a previous owner
      const status = await reporterStatus(chain, reporterAccount(config));
      if (!status.ready) throw new ApiError(503, "reporter_not_ready", status.reason);
      const job = await queueReport(tx, chain, who.keyId ? `key:${who.keyId}` : `wallet:${who.address}`, id, action, failedAt);
      return { status: 202, body: jobJson(job) };
    });

  app.post("/v1/offers/:id/reports/delivery", (req, reply) => report(req, reply, "confirmDelivery"));
  app.post("/v1/offers/:id/reports/failure", (req, reply) => report(req, reply, "reportFailure"));
  app.post("/v1/offers/:id/reports/completion", (req, reply) => report(req, reply, "settleCompleted"));

  app.get("/v1/offers/:id/reports", async (req) => {
    const who = await authenticate(db, req, "reporter:write");
    await requireAdmin(who);
    const { id } = zOfferId.parse(req.params);
    const { rows } = await db.query("SELECT * FROM reporter_jobs WHERE offer_id = $1 ORDER BY id", [id.toString()]);
    return { reports: rows.map(jobJson) };
  });

  return app;
}
