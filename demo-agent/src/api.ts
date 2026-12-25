import { randomUUID } from "node:crypto";
import { isAddressEqual, type Address, type Hex } from "viem";
import { parseSiweMessage } from "viem/siwe";
import { z } from "zod";
import type { Config } from "./config.ts";
import type { Wallet } from "./wallet.ts";

const amount = z.string().regex(/^\d{1,78}$/).transform(BigInt);
const hex = z.string().regex(/^0x[0-9a-fA-F]*$/).transform((v) => v as Hex);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((v) => v as Address);
const zTx = z.object({ description: z.string(), chainId: z.number(), to: address, data: hex, value: z.string() });
export type UnsignedTx = z.output<typeof zTx>;

const zListed = z.object({ offerId: z.string().regex(/^[1-9]\d{0,30}$/), gpu: z.object({ model: z.string().nullable() }) });
const zPayout = z.object({ buyerFee: amount, buyerRental: amount, buyerDeposit: amount });

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(base: string, method: "GET" | "POST" | "DELETE", path: string, schema: z.ZodType<T>, token?: string, body?: unknown): Promise<T> {
  const res = await fetch(base + path, {
    method,
    redirect: "error", // never send the key to another address
    signal: AbortSignal.timeout(20_000),
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      // A new key each time. The API counts a repeated payment for the same offer only once.
      ...(method === "POST" && { "idempotency-key": randomUUID() }),
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch((err) => {
    throw new ApiError(0, "unreachable", `The API could not be reached: ${err.cause?.code ?? err.name}`);
  });
  const reply: any = res.status === 204 ? undefined : await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, reply?.error?.code ?? "http_error", reply?.error?.message ?? `The API answered HTTP ${res.status}`);
  const parsed = schema.safeParse(reply);
  if (!parsed.success) throw new ApiError(res.status, "unexpected_reply", `The API sent an unexpected reply to ${path}`);
  return parsed.data;
}

export type Api = ReturnType<typeof createApi>;

/** What the agent does with its limited key. */
export function createApi(baseUrl: string, apiKey: string) {
  const prepare = (offerId: string, action: "reserve" | "redeem" | "settle") =>
    request(baseUrl, "POST", `/v1/offers/${offerId}/${action}`, z.object({ transactions: z.array(zTx) }), apiKey).then((r) => r.transactions);
  return {
    prepare,
    /** Offers the marketplace considers reservable: registered GPU, approved operator, not double-booked. */
    async reservable(): Promise<{ offerId: string; model: string | null }[]> {
      const offers = [];
      for (let after: string | null = "0"; after !== null;) {
        const page: { offers: z.output<typeof zListed>[]; next: string | null } = await request(
          baseUrl, "GET", `/v1/offers?limit=100&after=${after}`, z.object({ offers: z.array(zListed), next: z.string().nullable() }),
        );
        offers.push(...page.offers.map((o) => ({ offerId: o.offerId, model: o.gpu.model })));
        after = page.next;
      }
      return offers;
    },
    /** What the buyer got back, once the marketplace has seen the settlement. */
    refund: (offerId: string) =>
      request(baseUrl, "GET", `/v1/offers/${offerId}`, z.object({ payout: zPayout.nullable() }))
        .then(({ payout }) => payout && payout.buyerFee + payout.buyerRental + payout.buyerDeposit),
    account: () =>
      request(baseUrl, "GET", "/v1/account", z.object({
        address, pendingWithdrawal: amount, apiKey: z.object({ spendCap: amount, used: amount, expiresAt: z.string(), scopes: z.array(z.string()) }).nullable(),
      }), apiKey),
  };
}

const KEY_NAME = "DibsHub demo agent";

/** Signs in with the agent's wallet, after checking that the message is only a sign-in to this site. */
export async function openSession(config: Config, wallet: Wallet): Promise<string> {
  const challenge = await request(config.API_URL, "POST", "/v1/auth/challenge", z.object({ challengeId: z.string(), message: z.string() }), undefined, { address: wallet.address });
  const m = parseSiweMessage(challenge.message);
  if (m.domain !== new URL(config.SITE_URL).host || !m.address || !isAddressEqual(m.address, wallet.address) || m.chainId !== config.CHAIN_ID) {
    throw new Error(`Refused to sign: the message is not a sign-in to ${config.SITE_URL} for this wallet`);
  }
  const signature = await wallet.signMessage(challenge.message);
  return (await request(config.API_URL, "POST", "/v1/auth/session", z.object({ token: z.string() }), undefined, { challengeId: challenge.challengeId, signature })).token;
}

export const closeSession = (config: Config, session: string) => request(config.API_URL, "DELETE", "/v1/auth/session", z.any(), session);

/** Revokes every key an earlier setup made. Returns how many. */
export async function revokeKeys(config: Config, session: string): Promise<number> {
  const { apiKeys } = await request(config.API_URL, "GET", "/v1/api-keys", z.object({
    apiKeys: z.array(z.object({ id: z.string(), name: z.string(), revokedAt: z.string().nullable() })),
  }), session);
  const mine = apiKeys.filter((k) => k.name === KEY_NAME && !k.revokedAt);
  for (const key of mine) await request(config.API_URL, "DELETE", `/v1/api-keys/${key.id}`, z.any(), session);
  return mine.length;
}

export const createKey = (config: Config, session: string, cap: bigint, days: number) =>
  request(config.API_URL, "POST", "/v1/api-keys", z.object({ key: z.string().regex(/^dibs_key_[\w-]{43}$/) }), session, {
    name: KEY_NAME, scopes: ["account:read", "reservations:write", "settlements:write"], spendCap: String(cap),
    expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(),
  }).then((r) => r.key);
