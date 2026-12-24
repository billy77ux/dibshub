import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import type { Principal } from "./auth.ts";
import { withTx, type Db } from "./db.ts";
import { ApiError } from "./errors.ts";

export interface Result {
  status?: number;
  body: Record<string, unknown>;
  /** Added to the first response only. Never stored, so a replay does not contain it. */
  secret?: Record<string, unknown>;
}

/**
 * Runs `fn` at most once per caller and Idempotency-Key, and replays the stored response after that.
 *
 * The key is stored in the same transaction as the work. A concurrent duplicate waits on the primary key until the
 * first request finishes. A failed request rolls everything back, so it can be retried with the same key.
 */
export async function idempotent(
  db: Db, req: FastifyRequest, reply: FastifyReply, who: Principal, fn: (tx: PoolClient) => Promise<Result>,
): Promise<unknown> {
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[\x21-\x7e]{8,200}$/.test(key)) {
    throw new ApiError(400, "idempotency_key_required", "Send an Idempotency-Key header of 8 to 200 characters, such as a UUID.");
  }
  const principal = who.keyId ? `key:${who.keyId}` : `wallet:${who.address}`;
  const requestHash = createHash("sha256").update(JSON.stringify([req.method, req.url, req.body ?? null])).digest("hex");

  return withTx(db, async (tx) => {
    await tx.query("DELETE FROM idempotency_keys WHERE principal = $1 AND key = $2 AND created_at < now() - interval '24 hours'", [principal, key]);
    const inserted = await tx.query(
      "INSERT INTO idempotency_keys (principal, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [principal, key, requestHash],
    );
    if (inserted.rowCount === 0) {
      const { rows } = await tx.query("SELECT * FROM idempotency_keys WHERE principal = $1 AND key = $2", [principal, key]);
      if (rows[0].request_hash !== requestHash) {
        throw new ApiError(422, "idempotency_key_reused", "This Idempotency-Key was already used for a different request.");
      }
      reply.header("Idempotent-Replayed", "true").code(rows[0].status);
      return rows[0].response;
    }
    const { status = 200, body, secret } = await fn(tx);
    await tx.query("UPDATE idempotency_keys SET status = $3, response = $4 WHERE principal = $1 AND key = $2", [principal, key, status, body]);
    reply.code(status);
    return { ...body, ...secret };
  });
}
