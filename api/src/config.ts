import { getAddress, isAddress, type Address } from "viem";
import { z } from "zod";

const address = z.string().refine((v) => isAddress(v), "must be an address").transform((v) => getAddress(v));
/** Trims, because values piped into a CLI often end with a newline. Empty counts as unset. */
const blankIsUnset = (v: unknown) => (typeof v === "string" ? v.trim() || undefined : v);

/** Test networks only. Adding a network with real money here is a decision, not a setting. */
const NETWORKS: Record<number, { rpc?: string; hub?: string; usdc?: string; startBlock?: number; logRange: number; confirmations: number; overlap: number }> = {
  // Base Sepolia
  84532: {
    rpc: "https://sepolia.base.org", hub: "0xf96bf61D588C819334bf577372FB977793552BBc", usdc: "0x5924d25cAEA4b2eC50510110f39dc0b55C29ae69",
    startBlock: 75986643, logRange: 200, confirmations: 5, overlap: 60,
  },
  // Robinhood Chain testnet. Its blocks are about ten times faster, so the same times take more blocks.
  46630: { rpc: "https://rpc.testnet.chain.robinhood.com", logRange: 10_000, confirmations: 20, overlap: 300 },
  // Local test chain
  31337: { logRange: 200, confirmations: 5, overlap: 60 },
};
const optional = <T extends z.ZodType>(type: T) => z.preprocess(blankIsUnset, type.optional());

const schema = z.object({
  DATABASE_URL: z.preprocess(blankIsUnset, z.string()),
  CHAIN_ID: z.preprocess(blankIsUnset, z.coerce.number().default(84532)).refine((id) => id in NETWORKS, "must be a supported test network"),
  RPC_URL: optional(z.url()),
  BASE_SEPOLIA_RPC_URL: optional(z.url()), // the older name of RPC_URL
  HUB_ADDRESS: optional(address),
  USDC_ADDRESS: optional(address),
  START_BLOCK: optional(z.coerce.number().int().nonnegative()),
  LOG_RANGE: optional(z.coerce.number().int().min(100)),
  CONFIRMATIONS: optional(z.coerce.number().int().nonnegative()),
  // The marketplace's APIs on other networks. They are asked whether a GPU is already booked there.
  PEER_API_URLS: z.string().default("").transform((v) => v.split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean))
    .pipe(z.array(z.url({ protocol: /^https?$/ }))),
  REPORTER_PRIVATE_KEY: z.preprocess(
    blankIsUnset,
    z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be 0x followed by 64 hex characters").optional(),
  ),
  PUBLIC_URL: z.preprocess(blankIsUnset, z.url().default("http://localhost:3000")),
  CORS_ORIGINS: z.string().default("").transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean)),
  TRUST_PROXY: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  PORT: z.coerce.number().int().default(3000),
}).transform(({ BASE_SEPOLIA_RPC_URL, ...c }, ctx) => {
  const network = NETWORKS[c.CHAIN_ID]!;
  const need = <T>(name: string, value: T | undefined): T => {
    if (value === undefined) ctx.addIssue({ code: "custom", path: [name], message: `is required on chain ${c.CHAIN_ID}` });
    return value as T;
  };
  return {
    ...c,
    RPC_URL: need("RPC_URL", c.RPC_URL ?? BASE_SEPOLIA_RPC_URL ?? network.rpc),
    HUB_ADDRESS: need("HUB_ADDRESS", c.HUB_ADDRESS ?? (network.hub as Address | undefined)),
    USDC_ADDRESS: need("USDC_ADDRESS", c.USDC_ADDRESS ?? (network.usdc as Address | undefined)),
    START_BLOCK: need("START_BLOCK", c.START_BLOCK ?? network.startBlock),
    LOG_RANGE: c.LOG_RANGE ?? network.logRange,
    CONFIRMATIONS: c.CONFIRMATIONS ?? network.confirmations,
    /** Recent blocks fetched again on every sync. */
    OVERLAP: network.overlap,
  };
});

export type Config = z.output<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Names and rules only, never values: some of these are secrets.
    const problems = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment variables:\n${problems.join("\n")}`);
  }
  return result.data;
}
