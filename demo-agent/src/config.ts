import { homedir } from "node:os";
import { join } from "node:path";
import { getAddress, isAddress, type Address } from "viem";
import { z } from "zod";
import { parseUsdc } from "./money.ts";

const blankIsUnset = (v: unknown) => (typeof v === "string" ? v.trim() || undefined : v);
const text = (value: string) => z.preprocess(blankIsUnset, z.string().default(value));
const whole = (value: number, min: number, max: number) => z.preprocess(blankIsUnset, z.coerce.number().int().min(min).max(max).default(value));
const address = (value: Address) => text(value).refine((v) => isAddress(v), "must be an address").transform((v) => getAddress(v));
const usdc = z.preprocess(blankIsUnset, z.string("is required, for example 15").transform((v, ctx) => {
  const amount = parseUsdc(v);
  if (amount !== undefined && amount > 0n) return amount;
  ctx.addIssue({ code: "custom", message: "must be an amount above zero with at most 6 decimals, such as 15 or 0.5" });
  return z.NEVER;
}));

const isLocal = (url: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
const safeUrl = (v: string) => URL.canParse(v) && (new URL(v).protocol === "https:" || (new URL(v).protocol === "http:" && isLocal(new URL(v))));

const BASE = {
  API_URL: "https://api-production-087a674f.up.railway.app",
  RPC_URL: "https://sepolia.base.org",
  HUB_ADDRESS: "0xf96bf61D588C819334bf577372FB977793552BBc",
  USDC_ADDRESS: "0x5924d25cAEA4b2eC50510110f39dc0b55C29ae69",
} as const;

const schema = z.object({
  // The limits have no defaults: the person who starts the agent has to choose them.
  BUDGET_USDC: usdc,
  MAX_RENTAL_USDC: usdc,

  GPU_MODEL: text(""),
  MIN_MINUTES: whole(5, 1, 100_000),
  START_WITHIN_HOURS: whole(24, 1, 8_760),
  MAX_RENTALS: whole(1, 1, 1_000),
  JOB: text("nvidia-smi"),
  ACCESS_URL: text("http://127.0.0.1:8787").refine(safeUrl, "must be an https URL").transform((v) => new URL(v).origin),

  KEYSTORE: text(join(homedir(), ".foundry", "keystores", "dibshub-demo-agent")),
  KEYSTORE_PASSWORD_FILE: z.preprocess(blankIsUnset, z.string().optional()),
  DATA_DIR: text("data"),

  API_URL: text(BASE.API_URL).refine(safeUrl, "must be an https URL").transform((v) => new URL(v).origin),
  SITE_URL: text("https://dibshub.vercel.app").refine(safeUrl, "must be an https URL").transform((v) => new URL(v).origin),
  RPC_URL: text(BASE.RPC_URL).refine(safeUrl, "must be an https URL"),
  CHAIN_ID: whole(84532, 1, Number.MAX_SAFE_INTEGER),
  HUB_ADDRESS: address(BASE.HUB_ADDRESS),
  USDC_ADDRESS: address(BASE.USDC_ADDRESS),
}).refine((c) => c.MAX_RENTAL_USDC <= c.BUDGET_USDC, { path: ["MAX_RENTAL_USDC"], message: "must not be above BUDGET_USDC" })
  .refine((c) => [84532, 46630, 31337].includes(c.CHAIN_ID), { path: ["CHAIN_ID"], message: "must be a test network" })
  .superRefine((c, ctx) => {
    if (c.CHAIN_ID !== 46630) return;
    for (const name of Object.keys(BASE) as (keyof typeof BASE)[]) {
      if (c[name] === BASE[name]) ctx.addIssue({ code: "custom", path: [name], message: "must be set for Robinhood Chain Testnet" });
    }
  });

export type Config = z.output<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new Error(`Invalid settings:\n${result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n")}`);
  }
  return result.data;
}
