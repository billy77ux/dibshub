import { createServer, type Server } from "node:http";
import { recoverMessageAddress, type Hex } from "viem";
import { z } from "zod";
import type { Agent } from "./agent.ts";
import type { HubConfig } from "./api.ts";

export class AccessError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const KEY_TYPES = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ssh-rsa"];

/** Returns "type base64". Rejects options, comments and extra lines, which could smuggle in more than one key. */
export function parsePublicKey(input: string): string {
  const match = /^(\S+) ([A-Za-z0-9+/]{40,1400}={0,2})$/.exec(input);
  const [, type, data] = match ?? [];
  if (!type || !data || !KEY_TYPES.includes(type)) {
    throw new AccessError(400, `sshPublicKey must be "<type> <base64>" without a comment. Types: ${KEY_TYPES.join(", ")}.`);
  }
  const blob = Buffer.from(data, "base64");
  // A key is a series of fields, each with its length in front, that fill it exactly.
  const fields: Buffer[] = [];
  let at = 0;
  while (at + 4 <= blob.length) {
    const end = at + 4 + blob.readUInt32BE(at);
    if (end > blob.length) break;
    fields.push(blob.subarray(at + 4, end));
    at = end;
  }
  const expected = type === "ssh-ed25519" ? 2 : 3;
  if (blob.toString("base64") !== data || at !== blob.length || fields.length !== expected || fields[0]!.toString("latin1") !== type) {
    throw new AccessError(400, "sshPublicKey is damaged.");
  }
  return input;
}

/** What the buyer's wallet signs. It names the chain, contract and offer, so it is useless anywhere else. */
export const accessMessage = (hub: Pick<HubConfig, "chainId" | "hub">, offerId: string, sshPublicKey: string, issuedAt: number) =>
  `DibsHub SSH access | chain ${hub.chainId} | contract ${hub.hub} | offer ${offerId} | key ${sshPublicKey} | issued ${issuedAt}`;

const request = z.object({
  offerId: z.string().regex(/^[1-9]\d{0,30}$/),
  sshPublicKey: z.string().max(2_000).transform(parsePublicKey),
  issuedAt: z.number().int().positive(),
  signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/).transform((v) => v as Hex),
});

export async function handleAccess(agent: Agent, hub: HubConfig, body: unknown) {
  const parsed = request.safeParse(body);
  if (!parsed.success) throw new AccessError(400, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  const { offerId, sshPublicKey, issuedAt, signature } = parsed.data;
  const signer = await recoverMessageAddress({ message: accessMessage(hub, offerId, sshPublicKey, issuedAt), signature }).catch(() => null);
  if (!signer) throw new AccessError(401, "The signature is not valid.");
  return agent.requestAccess(signer, offerId, sshPublicKey, issuedAt);
}

const MAX_BODY = 8 * 1024;

export function createAccessServer(agent: Agent, hub: HubConfig): Server {
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    };
    try {
      if (req.method === "GET" && req.url === "/health") return send(200, agent.health());
      if (req.method !== "POST" || req.url !== "/access") throw new AccessError(404, "No such endpoint.");
      let text = "";
      for await (const chunk of req.setEncoding("utf8")) {
        text += chunk;
        if (text.length > MAX_BODY) throw new AccessError(413, "The request is too large.");
      }
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new AccessError(400, "The request is not JSON.");
      }
      send(200, await handleAccess(agent, hub, body));
    } catch (err) {
      if (err instanceof AccessError) send(err.status, { error: err.message });
      else send(500, { error: "Something went wrong." });
    }
  });
  server.maxConnections = 200;
  return server;
}
