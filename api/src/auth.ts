import { createHash, randomBytes } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { Address, Hex } from "viem";
import { createSiweMessage, generateSiweNonce } from "viem/siwe";
import type { Chain } from "./chain.ts";
import type { Config } from "./config.ts";
import type { Db, Queryable } from "./db.ts";
import { ApiError } from "./errors.ts";

export const SCOPES = [
  "account:read", // see the wallet's own reservations, spending and pending payouts
  "offers:write", // register GPUs, create and cancel offers
  "reservations:write", // reserve and redeem, within the spending cap
  "settlements:write", // settle offers and withdraw
  "reporter:write", // confirm delivery, report failure, verify completion; only the admin can issue it
] as const;
export type Scope = (typeof SCOPES)[number];

export interface Principal {
  /** Set for API keys, absent for wallet sessions. */
  keyId?: string;
  address: Address;
  scopes: readonly string[];
}

const CHALLENGE_MINUTES = 5;
const SESSION_HOURS = 12;

// Tokens are 256 random bits, so a plain SHA-256 is enough to store them safely.
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const newToken = (kind: "session" | "key") => `dibs_${kind}_${randomBytes(32).toString("base64url")}`;

export async function createChallenge(db: Db, config: Config, address: Address) {
  const url = new URL(config.PUBLIC_URL);
  const expiresAt = new Date(Date.now() + CHALLENGE_MINUTES * 60_000);
  const message = createSiweMessage({
    address,
    chainId: config.CHAIN_ID,
    domain: url.host,
    uri: url.origin,
    version: "1",
    nonce: generateSiweNonce(),
    statement: "Sign in to DibsHub. This does not send a transaction.",
    issuedAt: new Date(),
    expirationTime: expiresAt,
  });
  const { rows } = await db.query(
    "INSERT INTO auth_challenges (address, message, expires_at) VALUES ($1, $2, $3) RETURNING id",
    [address, message, expiresAt],
  );
  return { challengeId: rows[0].id as string, message, expiresAt };
}

export async function openSession(db: Db, chain: Chain, challengeId: string, signature: Hex) {
  // Deleting it first makes every challenge single-use, even when two requests race.
  const { rows } = await db.query(
    "DELETE FROM auth_challenges WHERE id = $1 RETURNING address, message, expires_at > now() AS valid",
    [challengeId],
  );
  const challenge = rows[0];
  if (!challenge?.valid || !(await chain.verifySignature(challenge.address, challenge.message, signature))) {
    throw new ApiError(401, "invalid_signature", "The challenge has expired, was already used, or the signature is wrong.");
  }
  const token = newToken("session");
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 3_600_000);
  await db.query("INSERT INTO sessions VALUES ($1, $2, $3)", [hashToken(token), challenge.address, expiresAt]);
  return { token, address: challenge.address as Address, expiresAt };
}

/** Identifies the caller. Wallet sessions can do everything their wallet can; API keys need the scope. */
export async function authenticate(db: Db, req: FastifyRequest, scope: Scope | "session"): Promise<Principal> {
  const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (!token) throw new ApiError(401, "unauthenticated", "Send Authorization: Bearer <session token or API key>.");

  if (token.startsWith("dibs_session_")) {
    const { rows } = await db.query("SELECT address FROM sessions WHERE token_hash = $1 AND expires_at > now()", [hashToken(token)]);
    if (!rows[0]) throw new ApiError(401, "unauthenticated", "This session is invalid or has expired.");
    return { address: rows[0].address, scopes: SCOPES };
  }

  const { rows } = await db.query(
    `UPDATE api_keys SET last_used_at = now()
     WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
     RETURNING id, address, scopes`,
    [hashToken(token)],
  );
  const key = rows[0];
  if (!key) throw new ApiError(401, "unauthenticated", "This API key is invalid, revoked or expired.");
  if (scope === "session") throw new ApiError(403, "session_required", "Sign in with a wallet to do this. API keys cannot.");
  if (!key.scopes.includes(scope)) throw new ApiError(403, "missing_scope", `This API key needs the ${scope} scope.`);
  return { keyId: key.id, address: key.address, scopes: key.scopes };
}

/** Holds part of an API key's spending cap for one payment. Wallet sessions have no cap. */
export async function holdSpend(
  tx: Queryable, who: Principal, offerId: bigint, kind: "reserve" | "redeem", amount: bigint,
): Promise<void> {
  if (!who.keyId) return;
  // Locking the key makes concurrent requests with it add up correctly.
  const key = (await tx.query("SELECT spend_cap FROM api_keys WHERE id = $1 AND revoked_at IS NULL FOR UPDATE", [who.keyId])).rows[0];
  if (!key) throw new ApiError(401, "unauthenticated", "This API key was revoked.");

  const existing = (await tx.query(
    `SELECT s.api_key_id, k.revoked_at IS NULL AND k.expires_at > now() AS key_active
     FROM spends s JOIN api_keys k ON k.id = s.api_key_id
     WHERE s.offer_id = $1 AND s.address = $2 AND s.kind = $3`,
    [offerId.toString(), who.address, kind],
  )).rows[0];
  if (existing?.api_key_id === who.keyId) return; // same payment prepared again
  if (existing?.key_active) {
    throw new ApiError(409, "prepared_by_another_key", "Another of this wallet's API keys already prepared this payment.");
  }

  const used = BigInt((await tx.query(
    "SELECT COALESCE(sum(amount), 0) AS used FROM spend_status WHERE api_key_id = $1 AND status <> 'released'", [who.keyId],
  )).rows[0].used);
  const cap = BigInt(key.spend_cap);
  if (used + amount > cap) {
    throw new ApiError(403, "spend_cap_exceeded", "This payment would exceed the API key's spending cap.", {
      cap: cap.toString(), used: used.toString(), required: amount.toString(),
    });
  }
  await tx.query(
    `INSERT INTO spends (offer_id, address, kind, api_key_id, amount) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (offer_id, address, kind) DO UPDATE SET api_key_id = excluded.api_key_id`,
    [offerId.toString(), who.address, kind, who.keyId, amount.toString()],
  );
}

export async function deleteExpired(db: Db): Promise<void> {
  await db.query("DELETE FROM auth_challenges WHERE expires_at < now()");
  await db.query("DELETE FROM sessions WHERE expires_at < now()");
  await db.query("DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours'");
}
